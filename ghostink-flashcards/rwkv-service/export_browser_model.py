# /// script
# requires-python = ">=3.13,<3.14"
# dependencies = ["torch>=2.9.1,<3", "numpy<3", "pandas<4", "lmdb", "tqdm", "tomli", "pyrefly-shape-extensions==1.4.0", "onnx", "onnxscript", "onnxruntime"]
# ///
"""Export and verify a single-step SRS RWKV checkpoint for Ghostink browsers."""
import argparse
import hashlib
import json
from pathlib import Path
import sys

import numpy as np
import onnx
import onnxruntime as ort
import torch


class LowRank(torch.nn.Module):
    """Plain modules expose the upstream TorchScript low-rank layers to torch.export."""
    def __init__(self, source, nonlinear):
        super().__init__()
        self.nonlinear = nonlinear
        self.a = torch.nn.Linear(source.A.weight.shape[1], source.A.weight.shape[0], bias=False)
        self.a.weight = source.A.weight
        self.b = torch.nn.Linear(source.B_and_lamb.weight.shape[1], source.B_and_lamb.weight.shape[0])
        self.b.weight = source.B_and_lamb.weight
        self.b.bias = source.B_and_lamb.bias

    def forward(self, x):
        x = self.a(x)
        return self.b(torch.tanh(x) if self.nonlinear else x)


class BrowserStep(torch.nn.Module):
    """Explicit state and first-review masks replace Python's optional recurrent states.

    State order is card, deck, note, preset, user. Each layer stores the time
    shift, recurrent matrix, and channel shift, as in upstream rwkv_rnn_model.py.
    """
    def __init__(self, model):
        super().__init__()
        self.model = model

    def forward(self, features, state, fresh):
        x = self.model.features2card(features)
        pieces = []
        offset = 0
        for group, module in enumerate(self.model.rwkv_modules):
            v0 = torch.zeros_like(x)
            for block in module.blocks:
                time = block.time_mixer
                channel = block.channel_mixer
                shift = state[:, offset:offset + 128].reshape(1, 1, 128)
                offset += 128
                matrix = state[:, offset:offset + 4096].reshape(1, 1, 4, 32, 32)
                offset += 4096
                channel_shift = state[:, offset:offset + 128].reshape(1, 1, 128)
                offset += 128
                is_new = fresh[group] > 0.5
                shift = torch.where(is_new, time.layer_norm(x.unsqueeze(1)), shift)
                matrix = torch.where(is_new, torch.zeros_like(matrix), matrix)
                x, v0, next_time = time(x, v0, (shift, matrix))
                channel_shift = torch.where(is_new, channel.layer_norm(x.unsqueeze(1)), channel_shift)
                x, next_channel = channel(x, channel_shift)
                pieces.extend([next_time[0].reshape(1, -1), next_time[1].reshape(1, -1), next_channel.reshape(1, -1)])
        x = self.model.prehead_norm(x)
        ahead = self.model.ahead_linear(self.model.head_ahead_logits(x))
        weights = torch.softmax(self.model.w_linear(self.model.head_w(x)), dim=-1)
        return ahead, weights, torch.cat(pieces, dim=1)


def export(benchmark, checkpoint, output):
    sys.path.insert(0, str(benchmark.resolve()))
    from rwkv.architecture import DEFAULT_ANKI_RWKV_CONFIG
    from rwkv.model.srs_model_rnn import SrsRWKVRnn

    torch.set_num_threads(1)
    torch.manual_seed(2025)
    model = SrsRWKVRnn(DEFAULT_ANKI_RWKV_CONFIG).eval()
    model.load_state_dict(torch.load(checkpoint, weights_only=True, map_location="cpu"))
    for module in model.rwkv_modules:
        for block in module.blocks:
            time = block.time_mixer
            time.v_lora_simple = LowRank(time.v_lora_simple, False)
            time.a_lora_simple = LowRank(time.a_lora_simple, False)
            time.d_lora_mlp = LowRank(time.d_lora_mlp, True)
    model.eval()
    step = BrowserStep(model).eval()
    args = (torch.randn(1, 92), torch.zeros(1, 69632), torch.ones(5))
    with torch.no_grad():
        original = model.review(args[0], None, None, None, None, None)
        explicit = step(*args)
        for actual, expected in zip(explicit[:2], original[:2]):
            torch.testing.assert_close(actual, expected, atol=1e-6, rtol=1e-5)
    program = torch.onnx.export(step, args, opset_version=18, dynamo=True, external_data=False,
                               input_names=["features", "state", "fresh"],
                               output_names=["ahead", "weights", "next_state"])
    output.parent.mkdir(parents=True, exist_ok=True)
    program.save(output, external_data=False)
    graph = onnx.load(output)
    metadata = {
        "format": "ghostink-rwkv-curve-v1",
        "checkpoint": hashlib.sha256(checkpoint.read_bytes()).hexdigest(),
        "groupSizes": [len(module.blocks) * 4352 for module in model.rwkv_modules],
        "pointSpace": (0.5 + (torch.exp(torch.linspace(0, 18.5, 128)) - 1) * np.exp(2.5)).tolist(),
        "stabilitySpace": (0.1 + (torch.exp(torch.linspace(0, 18.5, 128)) - 1) * np.exp(3.5)).tolist(),
    }
    onnx.helper.set_model_props(graph, {"ghostink.rwkv": json.dumps(metadata, separators=(",", ":"))})
    onnx.save(graph, output)
    options = ort.SessionOptions()
    options.enable_profiling = False
    options.intra_op_num_threads = 1
    session = ort.InferenceSession(str(output), sess_options=options, providers=["CPUExecutionProvider"])
    max_error = 0.0
    for _ in range(3):
        with torch.no_grad():
            expected = step(*args)
        actual = session.run(None, dict(zip(["features", "state", "fresh"], [value.numpy() for value in args])))
        for result, reference in zip(actual, expected):
            np.testing.assert_allclose(result, reference.numpy(), atol=1e-5, rtol=1e-4)
            max_error = max(max_error, float(np.max(np.abs(result - reference.numpy()))))
        args = (torch.randn(1, 92), expected[2], torch.zeros(5))
    print(f"Saved {output} ({output.stat().st_size / 1048576:.1f} MiB); maximum parity error {max_error:.8f}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--benchmark", type=Path, required=True)
    parser.add_argument("--checkpoint", type=Path, required=True)
    parser.add_argument("--output", type=Path, default=Path("ghostink-rwkv.onnx"))
    args = parser.parse_args()
    export(args.benchmark, args.checkpoint, args.output)


if __name__ == "__main__":
    main()
