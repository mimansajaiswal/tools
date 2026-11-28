/**
 * Pet Tracker - Main App Controller
 * Initialization, routing, and state management
 */

const APP_OAUTH_DEV_PASSWORD_KEY = 'oauth_dev_password';
const APP_OAUTH_BASE = 'https://notion-oauth-handler.mimansa-jaiswal.workers.dev';

const App = {
    state: {
        currentView: 'dashboard',
        activePetId: null,
        pets: [],
        eventTypes: [],
        isOnline: navigator.onLine,
        pendingAttachments: [],
        attachmentPreviews: [],
        existingEventMedia: [],
        deferredPrompt: null,
        addEventTypeOptions: [],
        addEventSelectedTypeId: null,
        addEventAvailableTags: [],
        addEventSelectedTags: []
    },

    /**
     * Initialize the app
     */
    init: async () => {
        console.log('[App] Initializing Pet Tracker...');

        // Register service worker
        if ('serviceWorker' in navigator) {
            try {
                await navigator.serviceWorker.register('./service-worker.js');
                console.log('[App] Service worker registered');
            } catch (e) {
                console.warn('[App] Service worker registration failed:', e);
            }
        }

        // Initialize database
        try {
            await PetTracker.DB.open();
            console.log('[App] Database ready');
        } catch (e) {
            console.error('[App] Database error:', e);
        }

        // Setup UI handlers
        PetTracker.UI.setupModalOverlays();
        PetTracker.UI.setupTabs();
        App.setupEventListeners();
        App.setupLocalOAuthDevFields();

        // Initialize Lucide icons
        if (window.lucide) lucide.createIcons();

        // Handle OAuth return (check for accessToken in URL)
        const oauthReturned = App.handleOAuthReturn();

        // Check onboarding status
        if (!PetTracker.Settings.isOnboardingDone() || !PetTracker.Settings.isConnected()) {
            App.showOnboarding();
        } else {
            await App.loadData();
            // Restore UI state from localStorage
            await App.restoreUIState();
        }

        // Online/offline handling
        window.addEventListener('online', async () => {
            App.state.isOnline = true;
            App.updateSyncStatus();
            PetTracker.UI.toast('Back online', 'success');
            // Sync.run() is called by Sync.init() listener
            if (AI.isConfigured()) {
                var pendingCount = await PetTracker.AIQueue.getPendingCount();
                if (pendingCount > 0) {
                    AI.processQueue();
                }
            }
        });

        window.addEventListener('offline', () => {
            App.state.isOnline = false;
            App.updateSyncStatus();
            PetTracker.UI.toast('You are offline - changes will sync when back online', 'warning');
        });

        // Initialize background sync engine
        if (PetTracker.Sync) {
            PetTracker.Sync.init();
        }

        // Reset stale AI queue items stuck in 'processing' state
        if (PetTracker.AIQueue && PetTracker.AIQueue.resetStaleProcessing) {
            PetTracker.AIQueue.resetStaleProcessing().then(function (count) {
                if (count > 0) console.log('[App] Reset ' + count + ' stale AI queue items');
            }).catch(function (e) {
                console.warn('[App] Failed to reset stale AI queue items:', e);
            });
        }

        // Handle share target
        if (window.location.search.includes('share=true')) {
            navigator.serviceWorker?.addEventListener('message', (event) => {
                if (event.data.type === 'SHARE_TARGET') {
                    App.handleShareTarget(event.data.files);
                }
            });

            // Also drain any pending shares from IndexedDB (fallback if postMessage missed)
            App.drainPendingShares();
        }

        // PWA install prompt
        window.addEventListener('beforeinstallprompt', (e) => {
            App.state.deferredPrompt = e;
            const installBtn = document.getElementById('installPwaBtn');
            if (installBtn) installBtn.classList.remove('hidden');
            const installBtnMobile = document.getElementById('installPwaBtnMobile');
            if (installBtnMobile) installBtnMobile.classList.remove('hidden');
            console.log('[App] PWA install prompt available');
        });

        window.addEventListener('appinstalled', () => {
            App.state.deferredPrompt = null;
            const installBtn = document.getElementById('installPwaBtn');
            if (installBtn) installBtn.classList.add('hidden');
            const installBtnMobile = document.getElementById('installPwaBtnMobile');
            if (installBtnMobile) installBtnMobile.classList.add('hidden');
            PetTracker.UI.toast('App installed successfully!', 'success');
            console.log('[App] PWA installed');
        });

        // Guard against stale overflow locks from prior menu/modal state.
        App.ensureScrollUnlocked();

        console.log('[App] Initialization complete');
    },

    /**
     * Setup global event listeners
     */
    setupEventListeners: () => {
        // Global keyboard shortcuts (Escape handled by UI.handleModalKeydown)
        document.addEventListener('keydown', (e) => {
            // Ctrl/Cmd + N opens add modal
            if ((e.ctrlKey || e.metaKey) && e.key === 'n') {
                e.preventDefault();
                App.openAddModal();
            }
        });

        // Navigation clicks
        document.querySelectorAll('[data-nav]').forEach(btn => {
            btn.addEventListener('click', () => {
                App.showView(btn.dataset.nav);
                // Close mobile menu after navigation
                App.closeMobileMenu();
            });
        });

        // Handle browser back/forward navigation
        window.addEventListener('popstate', (e) => {
            if (e.state?.view) {
                App.showView(e.state.view, false);
            } else {
                // Check URL for view param
                const url = new URL(window.location.href);
                const view = url.searchParams.get('view') || 'dashboard';
                App.showView(view, false);
            }
        });

        // Close custom dropdowns when clicking outside.
        document.addEventListener('click', (e) => {
            if (!e.target.closest('#addEventTypeInput') && !e.target.closest('#addEventTypeDropdown')) {
                App.closeAddEventTypeDropdown();
            }
            if (!e.target.closest('#addEventTagsDropdown')) {
                App.closeEventTagsMenu();
            }
            if (!e.target.closest('#petFilterDesktopDropdown')) {
                App.closeSidebarPetFilterMenu();
            }
        });
    },

    setupLocalOAuthDevFields: () => {
        const isLocal = location.hostname === 'localhost' || location.hostname === '127.0.0.1';
        const saved = (localStorage.getItem(APP_OAUTH_DEV_PASSWORD_KEY) || '').trim();

        document.querySelectorAll('[data-local-oauth-dev]').forEach(el => {
            el.classList.toggle('hidden', !isLocal);
        });

        ['settingsOAuthDevPassword', 'onboardingOAuthDevPassword'].forEach(id => {
            const input = document.getElementById(id);
            if (!input) return;
            input.value = saved;
            input.addEventListener('change', () => {
                const value = input.value.trim();
                if (value) localStorage.setItem(APP_OAUTH_DEV_PASSWORD_KEY, value);
                else localStorage.removeItem(APP_OAUTH_DEV_PASSWORD_KEY);
            });
        });
    },

    /**
     * Show a view
     */
    showView: (viewName, pushHistory = true) => {
        App.state.currentView = viewName;

        // Save UI state
        PetTracker.Settings.setUIState({ currentView: viewName });

        // Update nav active states
        document.querySelectorAll('[data-nav]').forEach(btn => {
            btn.classList.toggle('text-dull-purple', btn.dataset.nav === viewName);
            btn.classList.toggle('text-earth-metal', btn.dataset.nav !== viewName);
        });

        // Hide all views, show selected
        document.querySelectorAll('[data-view]').forEach(view => {
            view.classList.toggle('hidden', view.dataset.view !== viewName);
        });

        // Update header title
        const titles = {
            dashboard: 'Dashboard',
            calendar: 'Calendar',
            upcoming: 'Upcoming',
            analytics: 'Analytics',
            pets: 'Pets',
            contacts: 'Contacts',
            setup: 'Setup',
            settings: 'Settings'
        };
        const headerTitle = document.getElementById('headerTitle');
        if (headerTitle) headerTitle.textContent = titles[viewName] || viewName;

        const mobileActions = document.querySelector('.mobile-action-stack');
        if (mobileActions) {
            const shouldHide = ['setup'].includes(viewName);
            mobileActions.classList.toggle('hidden', shouldHide);
        }

        // Push to browser history for back/forward navigation
        if (pushHistory) {
            const url = new URL(window.location.href);
            url.searchParams.set('view', viewName);
            window.history.pushState({ view: viewName }, '', url.toString());
        }

        // Refresh icons
        if (window.lucide) lucide.createIcons();

        // View-specific initialization
        switch (viewName) {
            case 'dashboard':
                App.renderDashboard();
                break;
            case 'calendar':
                // Initialize calendar if not already done (restores view preference)
                if (typeof Calendar !== 'undefined' && !Calendar._initialized) {
                    Calendar.init();
                    Calendar._initialized = true;
                }
                Calendar.render();
                break;
            case 'upcoming':
                Care.renderUpcoming();
                break;
            case 'pets':
                Pets.renderList();
                break;
            case 'analytics':
                Analytics.render();
                break;
            case 'contacts':
                Contacts.renderList();
                break;
            case 'setup':
                Setup.render();
                break;
        }

        App.ensureScrollUnlocked();
    },

    /**
     * Load data from IndexedDB
     */
    loadData: async () => {
        try {
            App.state.pets = await PetTracker.DB.getAll(PetTracker.STORES.PETS);
            App.state.eventTypes = await PetTracker.DB.getAll(PetTracker.STORES.EVENT_TYPES);
            App.state.activePetId = PetTracker.Settings.getActivePet();

            // Populate pet filter dropdowns
            App.populatePetFilters();

            console.log(`[App] Loaded ${App.state.pets.length} pets, ${App.state.eventTypes.length} event types`);
        } catch (e) {
            console.error('[App] Error loading data:', e);
        }
    },

    /**
     * Populate pet filter dropdowns in sidebar
     */
    populatePetFilters: () => {
        App.renderSidebarPetFilter();
    },

    renderSidebarPetFilter: () => {
        const optionsEl = document.getElementById('petFilterDesktopOptions');
        if (!optionsEl) return;

        const activePet = App.state.activePetId || '';
        const options = [{ id: '', name: 'All Pets' }, ...(App.state.pets || [])]
            .sort((a, b) => {
                if (!a.id) return -1;
                if (!b.id) return 1;
                return (a.name || '').localeCompare(b.name || '');
            });

        optionsEl.innerHTML = options.map(opt => {
            const isSelected = (opt.id || '') === activePet;
            const encodedId = encodeURIComponent(opt.id || '');
            const petColor = opt.id ? (opt.color || '#8b7b8e') : null;
            return `
                <button type="button" class="multiselect-option multiselect-option-single ${isSelected ? 'is-selected' : ''}" onclick="App.selectSidebarPetFilter('${encodedId}')">
                    <span class="inline-flex items-center gap-2 min-w-0 flex-1">
                        ${petColor
                    ? `<span class="inline-block w-2.5 h-2.5 rounded-full flex-shrink-0" style="background:${petColor}"></span>`
                    : '<span class="inline-block w-2.5 h-2.5 rounded-full flex-shrink-0 bg-oatmeal"></span>'}
                        <span class="multiselect-option-text">${PetTracker.UI.escapeHtml(opt.name || 'All Pets')}</span>
                    </span>
                    ${isSelected ? '<i data-lucide="check" class="w-3.5 h-3.5 text-dull-purple"></i>' : ''}
                </button>
            `;
        }).join('');

        App.updateSidebarPetFilterLabel();
        if (window.lucide) lucide.createIcons();
    },

    updateSidebarPetFilterLabel: () => {
        const labelEl = document.getElementById('petFilterDesktopLabel');
        if (!labelEl) return;

        if (!App.state.activePetId) {
            labelEl.textContent = 'All Pets';
            labelEl.className = 'multiselect-label text-sm text-earth-metal';
            return;
        }

        const pet = (App.state.pets || []).find(p => p.id === App.state.activePetId);
        labelEl.textContent = pet?.name || 'All Pets';
        labelEl.className = 'multiselect-label text-sm text-charcoal';
    },

    toggleSidebarPetFilterMenu: () => {
        const menu = document.getElementById('petFilterDesktopMenu');
        const trigger = document.querySelector('#petFilterDesktopDropdown .multiselect-trigger');
        if (!menu || !trigger) return;

        const shouldOpen = menu.classList.contains('hidden');
        App.closeSidebarPetFilterMenu();
        if (!shouldOpen) return;

        menu.classList.remove('hidden');
        trigger.setAttribute('aria-expanded', 'true');
        App.renderSidebarPetFilter();
    },

    closeSidebarPetFilterMenu: () => {
        const menu = document.getElementById('petFilterDesktopMenu');
        const trigger = document.querySelector('#petFilterDesktopDropdown .multiselect-trigger');
        if (menu) menu.classList.add('hidden');
        if (trigger) trigger.setAttribute('aria-expanded', 'false');
    },

    selectSidebarPetFilter: (encodedPetId) => {
        let petId = '';
        try {
            petId = decodeURIComponent(encodedPetId || '');
        } catch (_) {
            petId = encodedPetId || '';
        }
        App.closeSidebarPetFilterMenu();
        App.filterByPet(petId || null);
    },

    /**
     * Restore UI state from localStorage
     */
    restoreUIState: async () => {
        const uiState = PetTracker.Settings.getUIState();
        const currentView = uiState.currentView || 'dashboard';

        // Restore pet filter if saved
        if (uiState.filterPetId) {
            App.state.activePetId = uiState.filterPetId;
        }
        App.updateSidebarPetFilterLabel();

        // Show the saved view (don't push to history on restore)
        App.showView(currentView, false);

        // If we were viewing a specific pet, restore that
        if (currentView === 'pets' && uiState.viewingPetId) {
            const pet = await Pets.get(uiState.viewingPetId);
            if (pet) {
                // Small delay to let the view render first
                setTimeout(() => Pets.showDetail(uiState.viewingPetId), 50);
            }
        }

        console.log('[App] Restored UI state:', { currentView, viewingPetId: uiState.viewingPetId, filterPetId: uiState.filterPetId });
    },

    /**
     * Show onboarding wizard
     */
    showOnboarding: () => {
        Onboarding.init();
        PetTracker.UI.openModal('onboardingModal');
    },

    /**
     * Open Add Event modal
     */
    openAddModal: async (prefill = {}) => {
        const form = document.getElementById('addEventForm');
        if (form) {
            form.reset();
            form.dataset.editId = '';
        }

        if (!prefill.keepAttachments) {
            App.clearAttachments();
        }
        App.state.existingEventMedia = Array.isArray(prefill.media) ? prefill.media.map(m => ({ ...m })) : [];
        App.renderAttachmentPreviews();

        // Update header
        const header = document.querySelector('#addEventModal .section-header');
        if (header) header.textContent = 'Add Event';

        // Populate pet dropdown
        const petSelect = document.getElementById('addEventPet');
        if (petSelect) {
            const activePet = prefill.pet || App.state.activePetId;
            petSelect.innerHTML = App.state.pets.map(p =>
                `<option value="${p.id}" ${p.id === activePet ? 'selected' : ''}>${p.name}</option>`
            ).join('');
            if (App.state.pets.length === 0) {
                petSelect.innerHTML = '<option value="">No pets - add one first</option>';
            }
            petSelect.onchange = async () => {
                await App.updateAddEventTypeOptions(petSelect.value, null, true);
            };
        }

        await App.initEventTagsDropdown(Array.isArray(prefill.tags) ? prefill.tags : []);

        const activePetId = petSelect?.value || prefill.pet || null;
        await App.updateAddEventTypeOptions(
            activePetId,
            prefill.type || null,
            true,
            prefill.severityLevelId || null
        );

        // Set defaults
        const dateInput = document.getElementById('addEventDate');
        if (dateInput) dateInput.value = prefill.date || PetTracker.UI.localDateYYYYMMDD();

        const timeInput = document.getElementById('addEventTime');
        if (timeInput) timeInput.value = prefill.time || new Date().toTimeString().slice(0, 5);
        const statusInput = document.getElementById('addEventStatus');
        if (statusInput) statusInput.value = prefill.status || 'Completed';

        // Clear other fields
        const valueInput = document.getElementById('addEventValue');
        if (valueInput) valueInput.value = prefill.value || '';
        const unitInput = document.getElementById('addEventUnit');
        if (unitInput) unitInput.value = prefill.unit || '';

        const notesInput = document.getElementById('addEventNotes');
        if (notesInput) notesInput.value = prefill.notes || '';

        // FIX #8: Clear and populate advanced fields
        const endDateInput = document.getElementById('addEventEndDate');
        if (endDateInput) endDateInput.value = prefill.endDate || '';
        const durationInput = document.getElementById('addEventDuration');
        if (durationInput) durationInput.value = prefill.duration ?? '';
        const costInput = document.getElementById('addEventCost');
        if (costInput) costInput.value = prefill.cost ?? '';
        const costCatInput = document.getElementById('addEventCostCategory');
        if (costCatInput) costCatInput.value = prefill.costCategory || '';
        const costCurrInput = document.getElementById('addEventCostCurrency');
        if (costCurrInput) costCurrInput.value = prefill.costCurrency || '';

        // Populate provider dropdown from contacts
        const providerSelect = document.getElementById('addEventProvider');
        if (providerSelect) {
            const contacts = await PetTracker.DB.getAll(PetTracker.STORES.CONTACTS);
            providerSelect.innerHTML = '<option value="">None</option>' +
                contacts.map(c => `<option value="${c.id}">${PetTracker.UI.escapeHtml(c.name)} (${c.role || 'Contact'})</option>`).join('');
            if (prefill.providerId) {
                providerSelect.value = prefill.providerId;
            }
        }

        PetTracker.UI.openModal('addEventModal');
        if (window.lucide) lucide.createIcons();
    },

    getAllowedEventTypesForPet: (petId) => {
        const allTypes = App.state.eventTypes || [];
        if (!petId) return allTypes;

        // Backward compatibility: before mappings are configured, keep all types visible.
        const hasAnyScopedType = allTypes.some(t => Array.isArray(t.relatedPetIds) && t.relatedPetIds.filter(Boolean).length > 0);
        if (!hasAnyScopedType) return allTypes;

        // Once mappings exist, only show event types explicitly assigned to this pet.
        return allTypes.filter(t => {
            const related = Array.isArray(t.relatedPetIds) ? t.relatedPetIds.filter(Boolean) : [];
            return related.includes(petId);
        });
    },

    closeAddEventTypeDropdown: () => {
        const dropdown = document.getElementById('addEventTypeDropdown');
        if (dropdown) dropdown.classList.remove('open');
    },

    openAddEventTypeDropdown: () => {
        const dropdown = document.getElementById('addEventTypeDropdown');
        if (dropdown) dropdown.classList.add('open');
    },

    setAddEventTypeSelection: async (typeId, forceDefaults = false, severityLevelId = null) => {
        const input = document.getElementById('addEventTypeInput');
        const hidden = document.getElementById('addEventType');
        const selected = App.state.addEventTypeOptions.find(t => t.id === typeId) || null;

        App.state.addEventSelectedTypeId = selected?.id || null;

        if (input) {
            input.value = selected ? selected.name : '';
        }
        if (hidden) {
            hidden.value = selected?.id || '';
        }

        await App.updateSeveritySelector(selected?.id || null, severityLevelId);
        if (selected?.id) {
            App.applyEventTypeDefaults(selected.id, forceDefaults);
            App.applyEventTypeDefaultTags(selected.id, forceDefaults);
        }
    },

    renderAddEventTypeOptions: (filter = '') => {
        const dropdown = document.getElementById('addEventTypeDropdown');
        if (!dropdown) return;

        const term = (filter || '').trim().toLowerCase();
        const options = App.state.addEventTypeOptions
            .filter(t => !term || (t.name || '').toLowerCase().includes(term))
            .sort((a, b) => (a.name || '').localeCompare(b.name || ''));

        if (options.length === 0) {
            dropdown.innerHTML = '<div class="combobox-option text-earth-metal">No matching event types</div>';
            return;
        }

        dropdown.innerHTML = options.map((t, idx) => `
            <div class="combobox-option ${idx === 0 ? 'highlighted' : ''}" data-value="${t.id}">
                ${PetTracker.UI.escapeHtml(t.name)}
            </div>
        `).join('');

        dropdown.querySelectorAll('.combobox-option[data-value]').forEach(opt => {
            opt.addEventListener('mousedown', async (e) => {
                e.preventDefault();
                await App.setAddEventTypeSelection(opt.dataset.value, true);
                App.closeAddEventTypeDropdown();
            });
        });
    },

    updateAddEventTypeOptions: async (petId, preferredTypeId = null, forceDefaults = false, severityLevelId = null) => {
        const input = document.getElementById('addEventTypeInput');
        const hidden = document.getElementById('addEventType');
        const dropdown = document.getElementById('addEventTypeDropdown');
        if (!input || !hidden || !dropdown) return;

        let allowedOptions = App.getAllowedEventTypesForPet(petId);
        if (preferredTypeId && !allowedOptions.some(t => t.id === preferredTypeId)) {
            const preferred = (App.state.eventTypes || []).find(t => t.id === preferredTypeId);
            if (preferred) {
                allowedOptions = [preferred, ...allowedOptions];
            }
        }
        App.state.addEventTypeOptions = allowedOptions;

        const current = preferredTypeId || App.state.addEventSelectedTypeId;
        const isCurrentAllowed = App.state.addEventTypeOptions.some(t => t.id === current);
        const selectedId = isCurrentAllowed ? current : null;

        if (App.state.addEventTypeOptions.length === 0) {
            input.value = '';
            hidden.value = '';
            App.state.addEventSelectedTypeId = null;
        }

        App.renderAddEventTypeOptions(input.value);
        await App.setAddEventTypeSelection(selectedId, forceDefaults, severityLevelId);

        input.onfocus = () => {
            App.renderAddEventTypeOptions(input.value);
            App.openAddEventTypeDropdown();
        };
        input.onclick = () => {
            App.renderAddEventTypeOptions(input.value);
            App.openAddEventTypeDropdown();
        };
        input.oninput = () => {
            const typed = (input.value || '').trim().toLowerCase();
            const exact = App.state.addEventTypeOptions.find(t => (t.name || '').toLowerCase() === typed);
            if (exact) {
                hidden.value = exact.id;
                App.state.addEventSelectedTypeId = exact.id;
            } else {
                hidden.value = '';
                App.state.addEventSelectedTypeId = null;
            }
            App.renderAddEventTypeOptions(input.value);
            App.openAddEventTypeDropdown();
        };
        input.onkeydown = (e) => {
            if (e.key === 'Escape') {
                App.closeAddEventTypeDropdown();
                return;
            }
            if (e.key === 'Enter') {
                e.preventDefault();
                const first = dropdown.querySelector('.combobox-option[data-value]');
                if (first) first.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
            }
        };
    },

    applyEventTypeDefaultTags: (eventTypeId, force = false) => {
        const eventType = (App.state.eventTypes || []).find(t => t.id === eventTypeId);
        if (!eventType) return;

        const defaultTags = Array.isArray(eventType.defaultTags)
            ? eventType.defaultTags.map(tag => (tag || '').trim()).filter(Boolean)
            : [];
        if (defaultTags.length === 0) return;

        const available = new Set(App.state.addEventAvailableTags || []);
        defaultTags.forEach(tag => available.add(tag));
        App.state.addEventAvailableTags = [...available].sort((a, b) => a.localeCompare(b));

        if (force && (App.state.addEventSelectedTags || []).length === 0) {
            App.state.addEventSelectedTags = [...new Set(defaultTags)].sort((a, b) => a.localeCompare(b));
            App.updateEventTagsLabel();
        }

        App.renderEventTagOptions();
    },

    collectExistingEventTags: async () => {
        const [events, eventTypes] = await Promise.all([
            PetTracker.DB.getAll(PetTracker.STORES.EVENTS),
            PetTracker.DB.getAll(PetTracker.STORES.EVENT_TYPES)
        ]);
        const tags = new Set();

        for (const e of events || []) {
            (e.tags || []).forEach(tag => {
                const normalized = (tag || '').trim();
                if (normalized) tags.add(normalized);
            });
        }
        for (const t of eventTypes || []) {
            (t.defaultTags || []).forEach(tag => {
                const normalized = (tag || '').trim();
                if (normalized) tags.add(normalized);
            });
        }

        return [...tags].sort((a, b) => a.localeCompare(b));
    },

    closeEventTagsMenu: () => {
        const menu = document.getElementById('addEventTagsMenu');
        const trigger = document.querySelector('#addEventTagsDropdown .multiselect-trigger');
        if (menu) menu.classList.add('hidden');
        if (trigger) trigger.setAttribute('aria-expanded', 'false');
    },

    toggleEventTagsMenu: () => {
        const menu = document.getElementById('addEventTagsMenu');
        const trigger = document.querySelector('#addEventTagsDropdown .multiselect-trigger');
        if (!menu || !trigger) return;

        const open = menu.classList.contains('hidden');
        if (open) {
            menu.classList.remove('hidden');
            trigger.setAttribute('aria-expanded', 'true');
            const search = document.getElementById('addEventTagsSearch');
            if (search) {
                search.focus();
                search.select();
            }
            App.renderEventTagOptions();
        } else {
            App.closeEventTagsMenu();
        }
    },

    updateEventTagsLabel: () => {
        const label = document.getElementById('addEventTagsLabel');
        const chips = document.getElementById('addEventTagsChips');
        if (!label || !chips) return;

        const tags = App.state.addEventSelectedTags || [];
        if (tags.length === 0) {
            label.innerHTML = 'Select or add tags...';
            label.className = 'multiselect-label text-sm text-earth-metal';
            chips.innerHTML = '';
            chips.classList.add('hidden');
            return;
        }

        const preview = tags.slice(0, 2).join(', ');
        label.innerHTML = tags.length > 2 ? `${PetTracker.UI.escapeHtml(preview)} <span class="multiselect-selected-count">+${tags.length - 2}</span>` : PetTracker.UI.escapeHtml(preview);
        label.className = 'multiselect-label text-sm text-charcoal';

        chips.classList.remove('hidden');
        chips.innerHTML = tags.map(tag => `
            <span class="multiselect-tag">
                ${PetTracker.UI.escapeHtml(tag)}
                <button type="button" aria-label="Remove ${PetTracker.UI.escapeHtml(tag)}" onclick="App.removeEventTag('${encodeURIComponent(tag)}')">×</button>
            </span>
        `).join('');
    },

    removeEventTag: (encodedTag) => {
        const decoded = decodeURIComponent(encodedTag || '');
        App.state.addEventSelectedTags = (App.state.addEventSelectedTags || []).filter(t => t !== decoded);
        App.updateEventTagsLabel();
        App.renderEventTagOptions();
    },

    toggleEventTagSelection: (tag) => {
        const value = (tag || '').trim();
        if (!value) return;

        if (!(App.state.addEventAvailableTags || []).includes(value)) {
            App.state.addEventAvailableTags = [...(App.state.addEventAvailableTags || []), value]
                .sort((a, b) => a.localeCompare(b));
        }

        const selected = new Set(App.state.addEventSelectedTags || []);
        if (selected.has(value)) selected.delete(value);
        else selected.add(value);

        App.state.addEventSelectedTags = [...selected].sort((a, b) => a.localeCompare(b));
        App.updateEventTagsLabel();
        App.renderEventTagOptions();
    },

    renderEventTagOptions: () => {
        const search = document.getElementById('addEventTagsSearch');
        const options = document.getElementById('addEventTagsOptions');
        if (!options) return;

        const term = (search?.value || '').trim();
        const termLower = term.toLowerCase();
        const selected = new Set(App.state.addEventSelectedTags || []);
        const all = App.state.addEventAvailableTags || [];
        const filtered = all.filter(tag => tag.toLowerCase().includes(termLower));

        let html = filtered.map(tag => `
            <label class="multiselect-option">
                <input type="checkbox" ${selected.has(tag) ? 'checked' : ''} onchange="App.toggleEventTagSelection(decodeURIComponent('${encodeURIComponent(tag)}'))">
                <span>${PetTracker.UI.escapeHtml(tag)}</span>
            </label>
        `).join('');

        const hasExact = all.some(tag => tag.toLowerCase() === termLower);
        if (term && !hasExact) {
            html += `
                <button type="button" class="multiselect-option w-full text-left" onclick="App.toggleEventTagSelection(decodeURIComponent('${encodeURIComponent(term)}'))">
                    + Add "${PetTracker.UI.escapeHtml(term)}"
                </button>
            `;
        }

        if (!html) {
            html = '<div class="text-xs text-earth-metal px-2 py-1">No tags yet</div>';
        }

        options.innerHTML = html;
    },

    initEventTagsDropdown: async (prefillTags = []) => {
        App.state.addEventAvailableTags = await App.collectExistingEventTags();
        App.state.addEventSelectedTags = [...new Set((prefillTags || []).map(t => (t || '').trim()).filter(Boolean))]
            .sort((a, b) => a.localeCompare(b));

        const search = document.getElementById('addEventTagsSearch');
        if (search) {
            search.value = '';
            search.onkeydown = (e) => {
                if (e.key === 'Escape') {
                    App.closeEventTagsMenu();
                } else if (e.key === 'Enter') {
                    e.preventDefault();
                    const value = search.value.trim();
                    if (value) App.toggleEventTagSelection(value);
                    search.value = '';
                    App.renderEventTagOptions();
                }
            };
        }

        App.updateEventTagsLabel();
        App.renderEventTagOptions();
        App.closeEventTagsMenu();
    },

    /**
     * Update severity selector based on event type
     */
    updateSeveritySelector: async (eventTypeId, selectedLevelId = null) => {
        const container = document.getElementById('addEventSeverityContainer');
        const select = document.getElementById('addEventSeverity');

        if (!container || !select) return;

        // Hide by default
        container.classList.add('hidden');
        select.innerHTML = '<option value="">-- Select Level --</option>';

        if (!eventTypeId) return;

        const eventType = App.state.eventTypes.find(t => t.id === eventTypeId);
        if (!eventType || !eventType.usesSeverity || !eventType.defaultScaleId) return;

        // Get scale levels for this scale
        const levels = await PetTracker.DB.query(
            PetTracker.STORES.SCALE_LEVELS,
            l => l.scaleId === eventType.defaultScaleId
        );

        if (levels.length === 0) return;

        // Sort by order
        levels.sort((a, b) => (a.order || 0) - (b.order || 0));

        // Populate dropdown
        select.innerHTML = '<option value="">-- Select Level --</option>' +
            levels.map(l => `<option value="${l.id}" ${l.id === selectedLevelId ? 'selected' : ''}>${PetTracker.UI.escapeHtml(l.name)}</option>`).join('');

        // Show container
        container.classList.remove('hidden');
    },

    /**
     * Apply defaults from selected event type to add-event fields
     */
    applyEventTypeDefaults: (eventTypeId, force = false) => {
        if (!eventTypeId) return;
        const eventType = App.state.eventTypes.find(t => t.id === eventTypeId);
        if (!eventType) return;

        const unitInput = document.getElementById('addEventUnit');
        if (unitInput && (force || !unitInput.value)) {
            unitInput.value = eventType.defaultUnit || '';
        }
    },

    /**
     * Save event from Add modal
     */
    saveEvent: async () => {
        const form = document.getElementById('addEventForm');
        if (!form) return;

        const editId = form.dataset.editId;
        const petId = document.getElementById('addEventPet')?.value;
        const eventTypeId = document.getElementById('addEventType')?.value;
        const date = document.getElementById('addEventDate')?.value;
        const time = document.getElementById('addEventTime')?.value;
        const notes = document.getElementById('addEventNotes')?.value;
        const value = document.getElementById('addEventValue')?.value;
        const unit = document.getElementById('addEventUnit')?.value?.trim() || null;
        const severityLevelId = document.getElementById('addEventSeverity')?.value || null;
        const status = document.getElementById('addEventStatus')?.value || 'Completed';

        if (!petId || !date) {
            PetTracker.UI.toast('Please fill required fields', 'error');
            return;
        }

        if (!eventTypeId) {
            PetTracker.UI.toast('Please select an event type', 'error');
            return;
        }

        const eventType = App.state.eventTypes.find(t => t.id === eventTypeId);

        const existingMedia = App.state.existingEventMedia || [];

        // FIX #8: Read advanced fields
        const endDate = document.getElementById('addEventEndDate')?.value || null;
        const duration = document.getElementById('addEventDuration')?.value;
        const cost = document.getElementById('addEventCost')?.value;
        const costCategory = document.getElementById('addEventCostCategory')?.value || null;
        const costCurrency = document.getElementById('addEventCostCurrency')?.value || null;
        const providerId = document.getElementById('addEventProvider')?.value || null;
        const tags = [...new Set(
            (App.state.addEventSelectedTags || [])
                .map(t => (t || '').trim())
                .filter(Boolean)
        )];

        const eventData = {
            title: eventType?.name || 'Event',
            petIds: [petId],
            eventTypeId: eventTypeId || null,
            startDate: time ? PetTracker.UI.localDateTimeWithOffset(date, time) : date,
            endDate: endDate || null,
            notes: notes || '',
            value: value ? parseFloat(value) : null,
            unit,
            severityLevelId: severityLevelId || null,
            status,
            duration: duration ? parseFloat(duration) : null,
            cost: cost ? parseFloat(cost) : null,
            costCategory,
            costCurrency,
            providerId,
            tags,
            media: existingMedia // Preserve existing media by default
        };

        try {
            // Process pending attachments (new files to add)
            if (App.state.pendingAttachments.length > 0) {
                PetTracker.UI.showLoading('Processing attachments...');
                const processedMedia = await Media.processAndStoreMedia(App.state.pendingAttachments);
                const errors = processedMedia.filter(m => m.error);
                const warnings = processedMedia.map(m => m.warning).filter(Boolean);
                if (errors.length > 0) {
                    PetTracker.UI.hideLoading();
                    PetTracker.UI.toast(`Attachment error: ${errors[0].error}`, 'error');
                    return;
                }

                // Add new media to existing media
                const newMedia = processedMedia
                    .filter(m => !m.error)
                    .map(m => ({
                        id: m.id,
                        type: m.type,
                        name: m.originalName,
                        size: m.uploadSize || m.originalSize
                    }));

                // Combine existing and new media
                eventData.media = [...existingMedia, ...newMedia];

                PetTracker.UI.hideLoading();
                if (warnings.length > 0) {
                    PetTracker.UI.toast(warnings[0], 'warning');
                }
            }

            if (editId) {
                await Events.update(editId, eventData);
                PetTracker.UI.toast('Event updated', 'success');
            } else {
                await Events.create({
                    ...eventData,
                    source: 'Manual'
                });
                PetTracker.UI.toast('Event saved', 'success');
            }

            App.clearAttachments();
            PetTracker.UI.closeModal('addEventModal');
            form.dataset.editId = '';

            // Refresh views
            App.renderDashboard();
            if (typeof Calendar !== 'undefined') Calendar.render?.();
        } catch (e) {
            console.error('[App] Error saving event:', e);
            PetTracker.UI.toast('Error saving event', 'error');
        }
    },

    /**
     * Classify attachment type for preview labels.
     */
    getAttachmentType: (file) => {
        const mime = file?.type || '';
        if (mime.startsWith('image/')) return 'image';
        if (mime.startsWith('video/')) return 'video';
        return 'file';
    },

    /**
     * Handle share target files
     */
    handleShareTarget: async (files) => {
        if (!files || files.length === 0) return;

        App.state.pendingAttachments = Array.from(files);
        App.state.attachmentPreviews = [];

        App.openAddModal({ keepAttachments: true });

        PetTracker.UI.toast(`Processing ${files.length} file(s)...`, 'info');

        try {
            for (const file of files) {
                const previewUrl = await Media.createThumbnailPreview(file);
                App.state.attachmentPreviews.push({
                    file,
                    previewUrl,
                    name: file.name,
                    type: App.getAttachmentType(file)
                });
            }
            App.renderAttachmentPreviews();
            PetTracker.UI.toast(`${files.length} file(s) ready to attach`, 'success');
            return true;
        } catch (e) {
            console.error('[App] Error processing shared files:', e);
            PetTracker.UI.toast('Error processing files', 'error');
            return false;
        }
    },

    /**
     * Drain pending shares from IndexedDB (fallback for postMessage timing issues)
     * FIX #4: Reconstruct File objects from stored ArrayBuffer data
     */
    drainPendingShares: async () => {
        const DB_NAME = 'PetTracker_ShareDB';
        const STORE_NAME = 'pendingShares';

        try {
            const db = await new Promise((resolve, reject) => {
                const request = indexedDB.open(DB_NAME, 2);
                request.onerror = () => reject(request.error);
                request.onsuccess = () => resolve(request.result);
                request.onupgradeneeded = (e) => {
                    const db = e.target.result;
                    if (db.objectStoreNames.contains(STORE_NAME)) {
                        db.deleteObjectStore(STORE_NAME);
                    }
                    db.createObjectStore(STORE_NAME, { keyPath: 'id' });
                };
            });

            const tx = db.transaction(STORE_NAME, 'readonly');
            const store = tx.objectStore(STORE_NAME);

            const allShares = await new Promise((resolve, reject) => {
                const request = store.getAll();
                request.onsuccess = () => resolve(request.result);
                request.onerror = () => reject(request.error);
            });

            if (allShares.length > 0) {
                // FIX #4: Each share is {id, name, type, data: ArrayBuffer, timestamp}
                // Reconstruct File objects from the stored ArrayBuffer data
                const files = allShares
                    .filter(share => share.data)
                    .map(share => new File([share.data], share.name || 'shared-file', { type: share.type || 'application/octet-stream' }));

                if (files.length > 0) {
                    console.log(`[App] Draining ${files.length} pending share files`);
                    if (!await App.handleShareTarget(files)) {
                        db.close();
                        return;
                    }
                }

                const deletion = db.transaction(STORE_NAME, 'readwrite');
                const committed = new Promise((resolve, reject) => {
                    deletion.oncomplete = resolve;
                    deletion.onerror = () => reject(deletion.error);
                    deletion.onabort = () => reject(deletion.error);
                });
                for (const share of allShares) deletion.objectStore(STORE_NAME).delete(share.id);
                await committed;
            }

            db.close();
        } catch (e) {
            console.warn('[App] Error draining pending shares:', e);
        }
    },

    /**
     * Render attachment previews in the add modal
     */
    renderAttachmentPreviews: () => {
        const container = document.getElementById('attachmentPreviewContainer');
        if (!container) return;

        const previews = App.state.attachmentPreviews;
        const existing = App.state.existingEventMedia || [];
        if (previews.length === 0 && existing.length === 0) {
            container.innerHTML = '';
            container.classList.add('hidden');
            return;
        }

        container.classList.remove('hidden');
        const existingHtml = existing.map((m, idx) => {
            const isImage = (m.type || '').startsWith('image') || /\.(png|jpe?g|gif|webp|heic)$/i.test(m.name || m.url || '');
            const status = m.fileUploadId || m.url ? 'Synced' : 'Local';
            return `
            <div class="relative group w-28 border border-oatmeal p-1">
                ${isImage && m.url
                    ? `<img src="${PetTracker.UI.escapeHtml(m.url)}" alt="${PetTracker.UI.escapeHtml(m.name || 'Attachment')}" class="w-full h-16 object-cover border border-oatmeal">`
                    : `<div class="w-full h-16 bg-oatmeal flex items-center justify-center border border-earth-metal">
                       <i data-lucide="file" class="w-6 h-6 text-earth-metal"></i>
                       </div>`
                }
                <p class="text-[10px] text-charcoal truncate mt-1">${PetTracker.UI.escapeHtml(m.name || 'Attachment')}</p>
                <p class="text-[9px] text-earth-metal truncate">${PetTracker.UI.escapeHtml(m.type || 'file')} // ${status}</p>
                <button type="button" onclick="App.removeExistingAttachment(${idx})" class="absolute -top-1 -right-1 w-5 h-5 bg-muted-pink text-charcoal flex items-center justify-center text-xs hover:bg-opacity-80" aria-label="Remove attachment">×</button>
            </div>`;
        }).join('');
        const newHtml = previews.map((p, idx) => `
            <div class="relative group">
                ${p.previewUrl
                ? `<img src="${p.previewUrl}" alt="${PetTracker.UI.escapeHtml(p.name)}" class="w-16 h-16 object-cover border border-oatmeal">`
                : `<div class="w-16 h-16 bg-oatmeal flex items-center justify-center border border-earth-metal">
                       <i data-lucide="file" class="w-6 h-6 text-earth-metal"></i>
                       </div>`
            }
                ${p.type === 'video' ? '<span class="absolute bottom-1 left-1 bg-charcoal text-white-linen text-[8px] px-1 font-mono">VIDEO</span>' : ''}
                ${p.type === 'file' ? '<span class="absolute bottom-1 left-1 bg-earth-metal text-white-linen text-[8px] px-1 font-mono">FILE</span>' : ''}
                <span class="absolute bottom-1 right-1 bg-dull-purple text-white-linen text-[8px] px-1 font-mono">LOCAL</span>
                <button type="button" onclick="App.removeAttachment(${idx})" class="absolute -top-1 -right-1 w-5 h-5 bg-muted-pink text-charcoal flex items-center justify-center text-xs hover:bg-opacity-80">×</button>
            </div>
        `).join('');
        container.innerHTML = existingHtml + newHtml;

        if (window.lucide) lucide.createIcons();
    },

    /**
     * Remove an attachment by index
     */
    removeAttachment: (index) => {
        const preview = App.state.attachmentPreviews[index];
        if (preview?.previewUrl) {
            Media.revokePreviewUrls([preview.previewUrl]);
        }
        App.state.pendingAttachments.splice(index, 1);
        App.state.attachmentPreviews.splice(index, 1);
        App.renderAttachmentPreviews();
    },

    removeExistingAttachment: (index) => {
        App.state.existingEventMedia.splice(index, 1);
        App.renderAttachmentPreviews();
    },

    /**
     * Clear all pending attachments
     */
    clearAttachments: () => {
        const urls = App.state.attachmentPreviews.map(p => p.previewUrl).filter(Boolean);
        Media.revokePreviewUrls(urls);
        App.state.pendingAttachments = [];
        App.state.attachmentPreviews = [];
        App.state.existingEventMedia = [];
        App.renderAttachmentPreviews();
    },

    /**
     * Check if there are unsaved attachments and confirm discard
     */
    confirmCloseAddModal: () => {
        if (App.state.pendingAttachments.length > 0) {
            PetTracker.UI.confirm(
                `You have ${App.state.pendingAttachments.length} unsaved attachment(s). Discard them?`,
                () => {
                    App.clearAttachments();
                    PetTracker.UI.closeModal('addEventModal');
                }
            );
        } else {
            PetTracker.UI.closeModal('addEventModal');
        }
    },

    /**
     * Handle file input change for attachments
     */
    handleFileInputChange: async (input) => {
        const files = Array.from(input.files || []);
        if (files.length === 0) return;

        PetTracker.UI.toast(`Processing ${files.length} file(s)...`, 'info');

        for (const file of files) {
            const previewUrl = await Media.createThumbnailPreview(file);
            App.state.pendingAttachments.push(file);
            App.state.attachmentPreviews.push({
                file,
                previewUrl,
                name: file.name,
                type: App.getAttachmentType(file)
            });
        }

        App.renderAttachmentPreviews();
        input.value = '';
    },

    /**
     * Update sync status indicator
     */
    updateSyncStatus: () => {
        const statusEl = document.getElementById('syncStatus');
        if (!statusEl) return;

        const isOnline = App.state.isOnline;
        const lastSync = PetTracker.Settings.getLastSync();

        statusEl.innerHTML = `
            <span class="w-2 h-2 rounded-full ${isOnline ? 'bg-dull-purple' : 'bg-muted-pink'}"></span>
            <span>${isOnline ? 'Online' : 'Offline'}</span>
        `;
        statusEl.classList.remove('hidden');
    },

    /**
     * Open settings modal
     */
    openSettings: () => {
        const settings = PetTracker.Settings.get();

        // Populate connection tab
        const workerUrl = document.getElementById('settingsWorkerUrl');
        if (workerUrl) workerUrl.value = settings.workerUrl || '';
        document.getElementById('settingsUseProxy').checked = settings.useProxy === true;

        const proxyToken = document.getElementById('settingsProxyToken');
        if (proxyToken) proxyToken.value = settings.proxyToken || '';

        const notionToken = document.getElementById('settingsNotionToken');
        if (notionToken) notionToken.value = settings.notionToken || '';

        // Show OAuth connection status
        const connectionStatus = document.getElementById('notionConnectionStatus');
        const connectionText = document.getElementById('notionConnectionStatusText');
        const connectBtn = document.getElementById('notionConnectBtn');

        if (connectionStatus && connectionText) {
            if (settings.notionOAuthData || settings.authMode === 'oauth') {
                connectionStatus.classList.remove('hidden');
                connectionText.textContent = 'Connected via OAuth';
                if (connectBtn) connectBtn.textContent = 'Reconnect with Notion';
            } else if (settings.notionToken) {
                connectionStatus.classList.remove('hidden');
                connectionText.textContent = 'Connected via Integration Token';
                connectionStatus.className = 'p-2 bg-oatmeal/50 border border-oatmeal text-sm text-charcoal';
            } else {
                connectionStatus.classList.add('hidden');
            }
        }

        // Populate AI tab
        const aiProvider = document.getElementById('settingsAiProvider');
        if (aiProvider) aiProvider.value = settings.aiProvider || 'openai';

        const aiModel = document.getElementById('settingsAiModel');
        if (aiModel) aiModel.value = settings.aiModel || '';

        const aiApiKey = document.getElementById('settingsAiApiKey');
        if (aiApiKey) aiApiKey.value = settings.aiApiKey || '';

        const aiEndpoint = document.getElementById('settingsAiEndpoint');
        if (aiEndpoint) aiEndpoint.value = settings.aiEndpoint || '';

        App.toggleAiEndpoint();

        // Populate Todoist tab
        const todoistEnabled = document.getElementById('settingsTodoistEnabled');
        if (todoistEnabled) todoistEnabled.checked = settings.todoistEnabled || false;

        const todoistToken = document.getElementById('settingsTodoistToken');
        if (todoistToken) {
            const showManualToken = (settings.todoistAuthMode || 'token') === 'token';
            todoistToken.value = showManualToken ? (settings.todoistToken || '') : '';
        }

        // Populate GCal tab
        const gcalEnabled = document.getElementById('settingsGcalEnabled');
        if (gcalEnabled) gcalEnabled.checked = settings.gcalEnabled || false;

        const gcalCalendarId = document.getElementById('settingsGcalCalendarId');
        if (gcalCalendarId) gcalCalendarId.value = settings.gcalCalendarId || '';

        const uploadCap = document.getElementById('settingsUploadCapMb');
        if (uploadCap) uploadCap.value = String(Number(settings.uploadCapMb) >= 20 ? 20 : 5);
        const defaultTimezone = document.getElementById('settingsDefaultTimezone');
        if (defaultTimezone) defaultTimezone.value = settings.defaultTimezone || PetTracker.UI.currentTimezone();

        if (typeof App.updateTodoistUI === 'function') App.updateTodoistUI();
        App.updateGcalUI();

        // Show data source mappings and populate with saved values
        const hasDataSources = settings.dataSources && Object.values(settings.dataSources).some(v => v);
        const dataSourceNames = settings.dataSourceNames || {};

        const storeMap = {
            'Pets': 'pets',
            'Events': 'events',
            'EventTypes': 'eventTypes',
            'Contacts': 'contacts',
            'Scales': 'scales',
            'ScaleLevels': 'scaleLevels'
        };

        // Always populate dropdowns with saved values (showing names)
        Object.entries(storeMap).forEach(([key, store]) => {
            const el = document.getElementById(`dsMap${key}`);
            if (!el) return;

            const savedId = settings.dataSources?.[store];
            const savedName = dataSourceNames[store];

            // Clear existing options
            el.innerHTML = '<option value="">Select...</option>';

            if (savedId) {
                const opt = document.createElement('option');
                opt.value = savedId;
                opt.text = savedName || `Database (${savedId.slice(0, 8)}...)`;
                opt.selected = true;
                el.appendChild(opt);
            }
        });

        PetTracker.UI.openModal('settingsModal');
        if (window.lucide) lucide.createIcons();
    },

    /**
     * Render dashboard view
     */
    renderDashboard: async () => {
        const container = document.querySelector('[data-view="dashboard"]');
        if (!container) return;

        const pets = App.state.pets;
        const recentEvents = await Events.getRecent(10);
        const protocolSummaries = {};
        for (const pet of pets) {
            protocolSummaries[pet.id] = await App.getPetCareProtocolSummary(pet);
        }
        const getActivityTileStyle = (hex) => {
            if (!hex || typeof hex !== 'string') {
                return 'background:#f8f6f3; border:1px solid rgba(212, 200, 184, 0.9); border-radius:8px;';
            }
            const clean = hex.replace('#', '').trim();
            const full = clean.length === 3 ? clean.split('').map(c => c + c).join('') : clean;
            if (!/^[0-9a-fA-F]{6}$/.test(full)) {
                return 'background:#f8f6f3; border:1px solid rgba(212, 200, 184, 0.9); border-radius:8px;';
            }
            const num = parseInt(full, 16);
            const r = (num >> 16) & 255;
            const g = (num >> 8) & 255;
            const b = num & 255;
            return `background: rgba(${r}, ${g}, ${b}, 0.16); border:1px solid rgba(${r}, ${g}, ${b}, 0.45); border-radius:8px;`;
        };

        if (pets.length === 0) {
            container.innerHTML = PetTracker.UI.emptyState(
                'paw-print',
                'No pets yet',
                'Add your first pet to get started'
            );
            if (window.lucide) lucide.createIcons();
            return;
        }

        container.innerHTML = `
            <div class="p-4 space-y-6">
                <!-- Pet Cards -->
                <div>
                    ${PetTracker.UI.sectionHeader(1, 'Your Pets')}
                    <div class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4 mt-3">
                        ${pets.map(pet => {
            // Determine pet avatar: photo > icon > species default
            const speciesIcon = PetTracker.UI.getSpeciesIcon(pet.species);
            let petAvatarHtml;
            if (pet.photo?.[0]?.url) {
                petAvatarHtml = `<img src="${pet.photo[0].url}" alt="${PetTracker.UI.escapeHtml(pet.name)}" class="w-full h-full object-cover">`;
            } else if (pet.icon) {
                petAvatarHtml = PetTracker.UI.renderIcon(pet.icon, speciesIcon, 'w-6 h-6');
            } else {
                petAvatarHtml = `<i data-lucide="${speciesIcon}" class="w-6 h-6 text-earth-metal"></i>`;
            }
            const protocol = protocolSummaries[pet.id];
            return `
                            <div class="card card-hover p-4 cursor-pointer" onclick="App.showPetDetail('${pet.id}')">
                                <div class="flex items-center gap-3">
                                    <div class="w-12 h-12 bg-oatmeal flex items-center justify-center overflow-hidden">
                                        ${petAvatarHtml}
                                    </div>
                                    <div class="flex-1 min-w-0">
                                        <h3 class="font-serif text-lg text-charcoal truncate">${PetTracker.UI.escapeHtml(pet.name)}</h3>
                                        <p class="meta-row text-xs">
                                            <span class="meta-value">${pet.species || 'Pet'}</span>
                                            ${pet.breed ? `<span class="meta-separator">//</span><span>${pet.breed}</span>` : ''}
                                        </p>
                                    </div>
                                    <div class="pet-dot" style="background-color: ${pet.color || '#8b7b8e'}"></div>
                                </div>
                                ${App.renderCareProtocolSummary(protocol, { petId: pet.id })}
                            </div>
                        `}).join('')}
                    </div>
                </div>

                <!-- Recent Activity -->
                <div>
                    ${PetTracker.UI.sectionHeader(2, 'Recent Activity')}
                    <div class="mt-3 space-y-2">
                        ${recentEvents.length === 0 ? `
                            <p class="text-earth-metal text-sm py-4">No recent activity</p>
                        ` : recentEvents.map(event => {
                const pet = pets.find(p => event.petIds?.includes(p.id));
                const eventType = App.state.eventTypes?.find(t => t.id === event.eventTypeId);
                // Determine event icon: event.icon > eventType.icon > lucide fallback
                const defaultIcon = eventType?.defaultIcon || 'activity';
                let eventIconHtml;
                if (event.icon) {
                    eventIconHtml = PetTracker.UI.renderIcon(event.icon, defaultIcon, 'w-4 h-4');
                } else if (eventType?.icon) {
                    eventIconHtml = PetTracker.UI.renderIcon(eventType.icon, defaultIcon, 'w-4 h-4');
                } else {
                    eventIconHtml = `<i data-lucide="${defaultIcon}" class="w-4 h-4 text-earth-metal"></i>`;
                }
                return `
                            <div class="card card-hover p-3 flex items-center gap-3 cursor-pointer" onclick="Calendar.showEventDetail('${event.id}')">
                                <div class="w-10 h-10 flex items-center justify-center flex-shrink-0" style="${getActivityTileStyle(pet?.color)}">
                                    ${eventIconHtml}
                                </div>
                                <div class="flex-1 min-w-0">
                                    <p class="text-sm text-charcoal truncate">${PetTracker.UI.escapeHtml(event.title || 'Event')}</p>
                                    <p class="meta-row text-xs">
                                        ${pet ? `<span class="meta-value">${PetTracker.UI.escapeHtml(pet.name)}</span><span class="meta-separator">·</span>` : ''}
                                        <span>${PetTracker.UI.formatRelative(event.startDate)}</span>
                                    </p>
                                </div>
                                <span class="badge ${event.status === 'Completed' ? 'badge-accent' : 'badge-light'}">${event.status}</span>
                            </div>
                        `}).join('')}
                    </div>
                </div>
            </div>
        `;

        if (window.lucide) lucide.createIcons();
    },

    getPetCareProtocolSummary: async (pet) => {
        const eventTypes = App.state.eventTypes || [];
        const events = await PetTracker.DB.query(
            PetTracker.STORES.EVENTS,
            e => e.petIds?.includes(pet.id)
        );
        const typeById = new Map(eventTypes.map(t => [t.id, t]));
        const byCategory = (category) => events
            .filter(e => typeById.get(e.eventTypeId)?.category === category)
            .sort((a, b) => new Date(b.startDate || 0) - new Date(a.startDate || 0));

        const activeMeds = eventTypes.filter(t =>
            t.active !== false &&
            t.isRecurring &&
            t.category === 'Medication' &&
            (!t.relatedPetIds?.length || t.relatedPetIds.includes(pet.id))
        );
        const upcoming = typeof Care !== 'undefined'
            ? await Care.getUpcoming({ horizon: 90, petIds: [pet.id] })
            : [];
        const dueVaccines = upcoming.filter(item => item.category === 'Vaccine');
        const lastVet = byCategory('Vet Visit')[0] || null;
        const weightType = eventTypes.find(t => t.category === 'Weight' || t.name?.toLowerCase().includes('weight'));
        const lastWeight = weightType
            ? events
                .filter(e => e.eventTypeId === weightType.id && e.value !== null && e.value !== undefined)
                .sort((a, b) => new Date(b.startDate || 0) - new Date(a.startDate || 0))[0] || null
            : null;

        return {
            activeMeds,
            dueVaccines,
            lastVet,
            lastWeight,
            nextTodo: upcoming[0] || null
        };
    },

    renderCareProtocolSummary: (summary, options = {}) => {
        if (!summary) return '';
        const showDivider = options.showDivider !== false;
        const nextTodo = summary.nextTodo
            ? `${PetTracker.UI.escapeHtml(summary.nextTodo.eventTypeName)} ${PetTracker.UI.formatDate(summary.nextTodo.dueDate)}`
            : 'None scheduled';
        const dueVaccine = summary.dueVaccines?.[0]
            ? `${PetTracker.UI.escapeHtml(summary.dueVaccines[0].eventTypeName)} ${PetTracker.UI.formatDate(summary.dueVaccines[0].dueDate)}`
            : 'None due';
        const lastVet = summary.lastVet
            ? PetTracker.UI.formatDate(summary.lastVet.startDate)
            : 'Not logged';
        const lastWeight = summary.lastWeight
            ? `${summary.lastWeight.value} ${summary.lastWeight.unit || ''}`.trim()
            : 'Not logged';
        const petId = options.petId || '';
        const actionAttrs = (action) => petId
            ? `role="button" tabindex="0" onclick="event.stopPropagation(); App.${action}('${petId}')" onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();event.stopPropagation();App.${action}('${petId}')}"`
            : '';

        return `
            <div class="${showDivider ? 'mt-4 pt-3 border-t border-oatmeal' : ''} grid grid-cols-1 gap-1.5 text-xs">
                <div class="flex justify-between gap-2 ${petId ? 'cursor-pointer hover:text-dull-purple' : ''}" ${actionAttrs('openProtocolActiveMeds')}><span class="text-earth-metal">Active meds</span><span class="text-charcoal text-right">${summary.activeMeds?.length || 0}</span></div>
                <div class="flex justify-between gap-2 ${petId ? 'cursor-pointer hover:text-dull-purple' : ''}" ${actionAttrs('openProtocolDueVaccines')}><span class="text-earth-metal">Due vaccine</span><span class="text-charcoal text-right truncate">${dueVaccine}</span></div>
                <div class="flex justify-between gap-2"><span class="text-earth-metal">Last vet</span><span class="text-charcoal text-right">${lastVet}</span></div>
                <div class="flex justify-between gap-2"><span class="text-earth-metal">Last weight</span><span class="text-charcoal text-right">${lastWeight}</span></div>
                <div class="flex justify-between gap-2 ${petId ? 'cursor-pointer hover:text-dull-purple' : ''}" ${actionAttrs('logProtocolNextTodo')}><span class="text-earth-metal">Next todo</span><span class="text-charcoal text-right truncate">${nextTodo}</span></div>
            </div>
        `;
    },

    openProtocolActiveMeds: async (petId) => {
        const pet = App.state.pets.find(p => p.id === petId);
        const summary = pet ? await App.getPetCareProtocolSummary(pet) : null;
        const first = summary?.activeMeds?.[0];
        App.showView('setup');
        if (typeof Setup !== 'undefined') {
            Setup.switchTab('eventTypes');
            setTimeout(() => Setup.showEventTypeModal(first?.id || null), 0);
        }
    },

    openProtocolDueVaccines: async (petId) => {
        const pet = App.state.pets.find(p => p.id === petId);
        const summary = pet ? await App.getPetCareProtocolSummary(pet) : null;
        const first = summary?.dueVaccines?.[0];
        if (first?.eventTypeId && typeof Setup !== 'undefined') {
            App.showView('setup');
            Setup.switchTab('eventTypes');
            setTimeout(() => Setup.showEventTypeModal(first.eventTypeId), 0);
            return;
        }
        App.openAddModal({ pet: petId });
    },

    logProtocolNextTodo: async (petId) => {
        const pet = App.state.pets.find(p => p.id === petId);
        const summary = pet ? await App.getPetCareProtocolSummary(pet) : null;
        const item = summary?.nextTodo;
        if (!item) {
            App.openAddModal({ pet: petId });
            return;
        }
        const due = String(item.dueDate || '');
        const match = due.match(/^(\d{4}-\d{2}-\d{2})(?:T(\d{2}:\d{2}))?/);
        App.openAddModal({
            pet: petId,
            type: item.eventTypeId,
            date: match?.[1] || PetTracker.UI.localDateYYYYMMDD(),
            time: match?.[2] || '',
            status: 'Completed'
        });
    },

    /**
     * Show pet detail
     */
    showPetDetail: (petId) => {
        const pet = App.state.pets.find(p => p.id === petId);
        if (!pet) return;

        PetTracker.Settings.setActivePet(petId);
        App.state.activePetId = petId;

        // Navigate to pets view and show the pet detail
        App.showView('pets');
        Pets.showDetail(petId);
    },

    /**
     * Filter by pet (sidebar filter)
     */
    filterByPet: (petId) => {
        App.state.activePetId = petId || null;
        PetTracker.Settings.setActivePet(petId || null);

        // Save to UI state
        PetTracker.Settings.setUIState({ filterPetId: petId || null });

        // Keep sidebar filter label/options in sync.
        App.updateSidebarPetFilterLabel();
        App.renderSidebarPetFilter();

        // Re-render current view
        if (App.state.currentView === 'dashboard') {
            App.renderDashboard();
        } else if (App.state.currentView === 'calendar') {
            Calendar.state.filters.petIds = petId ? [petId] : [];
            Calendar.render();
        }
    },

    /**
     * Toggle mobile menu
     */
    toggleMobileMenu: () => {
        const sidebar = document.querySelector('aside');
        if (!sidebar) return;

        // Create overlay if doesn't exist
        let overlay = document.getElementById('mobileMenuOverlay');
        if (!overlay) {
            overlay = document.createElement('div');
            overlay.id = 'mobileMenuOverlay';
            overlay.className = 'mobile-menu-overlay hidden';
            overlay.onclick = () => App.toggleMobileMenu();
            document.body.appendChild(overlay);
        }

        const isOpen = sidebar.classList.contains('mobile-menu-open');

        if (isOpen) {
            // Close menu
            sidebar.classList.remove('mobile-menu-open');
            overlay.classList.add('hidden');
            document.body.style.overflow = '';
        } else {
            // Open menu
            sidebar.classList.add('mobile-menu-open');
            overlay.classList.remove('hidden');
            document.body.style.overflow = 'hidden';
        }
    },

    /**
     * Close mobile menu (helper for navigation clicks)
     */
    closeMobileMenu: () => {
        const sidebar = document.querySelector('aside');
        const overlay = document.getElementById('mobileMenuOverlay');
        if (sidebar) sidebar.classList.remove('mobile-menu-open');
        if (overlay) overlay.classList.add('hidden');
        App.ensureScrollUnlocked();
    },

    /**
     * Keep body scroll unlocked unless a modal or mobile menu is actively open.
     */
    ensureScrollUnlocked: () => {
        const sidebar = document.querySelector('aside');
        const menuOpen = !!sidebar?.classList.contains('mobile-menu-open');
        const modalOpen = !!document.querySelector('[role="dialog"]:not(.hidden)');
        if (!menuOpen && !modalOpen) {
            document.body.style.overflow = '';
        }
    },

    /**
     * Open add pet modal
     */
    openAddPetModal: () => {
        PetTracker.UI.openModal('addPetModal');
    },

    /**
     * Reset app with confirmation
     */
    confirmReset: () => {
        PetTracker.UI.confirm(
            'This will delete all local data including pets, events, and settings. Data synced to Notion will not be affected. Continue?',
            async () => {
                PetTracker.UI.showLoading('Resetting app...');
                await PetTracker.resetApp();
            }
        );
    },

    /**
     * Prompt PWA installation
     */
    promptInstall: async () => {
        if (!App.state.deferredPrompt) {
            PetTracker.UI.toast('Install not available', 'info');
            return;
        }

        try {
            App.state.deferredPrompt.prompt();
            const { outcome } = await App.state.deferredPrompt.userChoice;
            console.log('[App] PWA install outcome:', outcome);
            App.state.deferredPrompt = null;

            const installBtn = document.getElementById('installPwaBtn');
            if (installBtn) installBtn.classList.add('hidden');
            const installBtnMobile = document.getElementById('installPwaBtnMobile');
            if (installBtnMobile) installBtnMobile.classList.add('hidden');
        } catch (e) {
            console.error('[App] PWA install error:', e);
        }
    },

    /**
     * Start Notion OAuth flow using centralized OAuth handler
     * Uses redirect-based flow with return URL for multi-app support on same domain
     * Matches the approach used in ghostink-flashcards
     */
    startNotionOAuth: async () => {
        // Save any current settings before redirect
        const workerUrl = document.getElementById('settingsWorkerUrl')?.value?.trim();
        const proxyToken = document.getElementById('settingsProxyToken')?.value?.trim();
        PetTracker.Settings.set({ workerUrl, proxyToken, useProxy: document.getElementById('settingsUseProxy').checked });

        PetTracker.UI.showLoading('Starting Notion sign-in...');

        // Build return URL with full path so OAuth handler knows where to redirect
        const returnUrl = encodeURIComponent(window.location.href);
        const isLocal = location.hostname === 'localhost' || location.hostname === '127.0.0.1';

        try {
            if (isLocal) {
                const inputPassword = document.getElementById('settingsOAuthDevPassword')?.value?.trim() || '';
                if (inputPassword) localStorage.setItem(APP_OAUTH_DEV_PASSWORD_KEY, inputPassword);
                const devPassword = inputPassword || (localStorage.getItem(APP_OAUTH_DEV_PASSWORD_KEY) || '').trim();
                if (!devPassword) {
                    PetTracker.UI.hideLoading();
                    PetTracker.UI.toast('Enter the local OAuth dev password first', 'warning');
                    return;
                }

                const unlockRes = await fetch(`${APP_OAUTH_BASE}/auth/dev-unlock`, {
                    method: 'POST',
                    headers: { 'X-OAuth-Dev-Password': devPassword }
                });
                if (!unlockRes.ok) {
                    const msg = await unlockRes.text().catch(() => '');
                    throw new Error(msg || `Dev unlock failed (${unlockRes.status})`);
                }

                const data = await unlockRes.json();
                const unlockToken = (data?.unlockToken || '').trim();
                if (!unlockToken) throw new Error('Dev unlock token missing');

                window.location.href = `${APP_OAUTH_BASE}/auth/login?from=${returnUrl}&dev_unlock=${encodeURIComponent(unlockToken)}`;
                return;
            }

            window.location.href = `${APP_OAUTH_BASE}/auth/login?from=${returnUrl}`;
        } catch (e) {
            PetTracker.UI.hideLoading();
            PetTracker.UI.toast(`OAuth start failed: ${e?.message || 'unknown error'}`, 'error');
        }
    },

    /**
     * Handle OAuth return - check for accessToken or gcalAccessToken in URL params or hash
     */
    handleOAuthReturn: () => {
        const hashParams = new URLSearchParams(window.location.hash.replace('#', '?'));
        const searchParams = new URLSearchParams(window.location.search);
        const notionToken = hashParams.get('token') || hashParams.get('accessToken') ||
            searchParams.get('token') || searchParams.get('accessToken');
        const gcalToken = hashParams.get('gcalAccessToken') || searchParams.get('gcalAccessToken');
        const gcalEmail = hashParams.get('gcalEmail') || searchParams.get('gcalEmail');
        const todoistToken = hashParams.get('todoistAccessToken') || hashParams.get('todoistToken') ||
            searchParams.get('todoistAccessToken') || searchParams.get('todoistToken');
        const todoistEmail = hashParams.get('todoistEmail') || searchParams.get('todoistEmail');

        let handled = false;

        if (notionToken) {
            PetTracker.Settings.set({
                notionToken,
                authMode: 'oauth',
                notionOAuthData: {
                    access_token: notionToken,
                    acquiredAt: new Date().toISOString()
                }
            });
            PetTracker.UI.toast('Connected to Notion!', 'success');

            const settings = PetTracker.Settings.get();

            // If we were in onboarding, populate the token field and trigger database scan
            if (settings.onboardingInProgress) {
                setTimeout(() => {
                    // Populate the token field in onboarding
                    const tokenField = document.getElementById('onboardingNotionToken');
                    if (tokenField) tokenField.value = notionToken;

                    // Clear the flag but keep the step
                    PetTracker.Settings.set({ onboardingInProgress: false });

                    // Trigger database scan
                    if (typeof Onboarding !== 'undefined' && Onboarding.findDatabases) {
                        Onboarding.findDatabases();
                    }
                }, 300);
            } else if (PetTracker.API.transportReady(settings)) {
                setTimeout(() => App.scanDataSources(), 500);
            }
            handled = true;
        }

        if (gcalToken) {
            const gcalSettings = { gcalAccessToken: gcalToken, gcalEnabled: true };
            if (gcalEmail) gcalSettings.gcalUserEmail = gcalEmail;
            PetTracker.Settings.set(gcalSettings);
            PetTracker.UI.toast('Connected to Google Calendar!', 'success');

            setTimeout(() => {
                if (typeof App.updateGcalUI === 'function') App.updateGcalUI();
            }, 100);
            handled = true;
        }

        if (todoistToken) {
            const todoistSettings = {
                todoistEnabled: true,
                todoistAuthMode: 'oauth',
                todoistLastCompletedSyncAt: '',
                todoistOAuthData: {
                    access_token: todoistToken,
                    acquiredAt: new Date().toISOString(),
                    email: todoistEmail || ''
                }
            };
            PetTracker.Settings.set(todoistSettings);
            PetTracker.UI.toast('Connected to Todoist!', 'success');
            if (typeof App.updateTodoistUI === 'function') {
                setTimeout(() => App.updateTodoistUI(), 100);
            }
            handled = true;
        }

        if (handled) {
            try {
                const cleanUrl = new URL(window.location.href);
                cleanUrl.searchParams.delete('token');
                cleanUrl.searchParams.delete('accessToken');
                cleanUrl.searchParams.delete('botId');
                cleanUrl.searchParams.delete('workspaceName');
                cleanUrl.searchParams.delete('workspaceIcon');
                cleanUrl.searchParams.delete('gcalAccessToken');
                cleanUrl.searchParams.delete('gcalEmail');
                cleanUrl.searchParams.delete('todoistAccessToken');
                cleanUrl.searchParams.delete('todoistToken');
                cleanUrl.searchParams.delete('todoistEmail');
                cleanUrl.hash = '';
                window.history.replaceState({}, document.title, cleanUrl.pathname + cleanUrl.search);
            } catch (e) {
                console.warn('History replaceState failed:', e);
            }
        }

        return handled;
    },

    /**
     * Save settings from settings modal
     */
    saveSettings: () => {
        // Collect data source mappings (6 databases after simplification)
        const dataSources = {
            pets: '',
            events: '',
            eventTypes: '',
            contacts: '',
            scales: '',
            scaleLevels: ''
        };
        const dataSourceNames = {
            pets: '',
            events: '',
            eventTypes: '',
            contacts: '',
            scales: '',
            scaleLevels: ''
        };
        const storeKeyMap = {
            'Pets': 'pets',
            'Events': 'events',
            'EventTypes': 'eventTypes',
            'Contacts': 'contacts',
            'Scales': 'scales',
            'ScaleLevels': 'scaleLevels'
        };

        ['Pets', 'Events', 'EventTypes', 'Contacts', 'Scales', 'ScaleLevels'].forEach(key => {
            const el = document.getElementById(`dsMap${key}`);
            const storeKey = storeKeyMap[key];
            if (!storeKey) return;

            dataSources[storeKey] = el?.value || '';
            if (el?.value && el.selectedIndex >= 0) {
                dataSourceNames[storeKey] = el.options[el.selectedIndex].text;
            } else {
                dataSourceNames[storeKey] = '';
            }
        });

        const notionToken = document.getElementById('settingsNotionToken')?.value?.trim() || '';
        const todoistTokenInput = document.getElementById('settingsTodoistToken')?.value?.trim() || '';
        const gcalEnabled = document.getElementById('settingsGcalEnabled')?.checked || false;
        const existing = PetTracker.Settings.get();
        const uploadCapRaw = Number(document.getElementById('settingsUploadCapMb')?.value || existing.uploadCapMb || 5);
        const uploadCapMb = uploadCapRaw >= 20 ? 20 : 5;
        const defaultTimezone = (document.getElementById('settingsDefaultTimezone')?.value || '').trim() || PetTracker.UI.currentTimezone();
        const existingOAuthToken = existing.notionOAuthData?.access_token || '';
        const usingOAuthToken = !!existingOAuthToken && notionToken === existingOAuthToken;

        const existingTodoistOAuthToken = existing.todoistOAuthData?.access_token || '';
        const todoistUsingManualToken = !!todoistTokenInput;
        const todoistAuthMode = todoistUsingManualToken
            ? 'token'
            : (existingTodoistOAuthToken ? 'oauth' : (existing.todoistAuthMode || 'token'));
        const nextTodoistToken = todoistUsingManualToken
            ? todoistTokenInput
            : (existingTodoistOAuthToken ? (existing.todoistToken || '') : '');
        const nextTodoistOAuthData = todoistUsingManualToken ? null : (existing.todoistOAuthData || null);
        const existingTodoistEffectiveToken = (existing.todoistAuthMode === 'oauth')
            ? (existing.todoistOAuthData?.access_token || existing.todoistToken || '')
            : (existing.todoistToken || existing.todoistOAuthData?.access_token || '');
        const nextTodoistEffectiveToken = (todoistAuthMode === 'oauth')
            ? (nextTodoistOAuthData?.access_token || nextTodoistToken || '')
            : (nextTodoistToken || nextTodoistOAuthData?.access_token || '');
        const todoistTokenChanged = existingTodoistEffectiveToken !== nextTodoistEffectiveToken;

        const settings = {
            useProxy: document.getElementById('settingsUseProxy').checked,
            workerUrl: document.getElementById('settingsWorkerUrl')?.value?.trim() || '',
            proxyToken: document.getElementById('settingsProxyToken')?.value?.trim() || '',
            notionToken,
            authMode: usingOAuthToken ? 'oauth' : (notionToken ? 'token' : (existing.authMode || 'token')),
            notionOAuthData: usingOAuthToken ? existing.notionOAuthData : (notionToken ? null : existing.notionOAuthData),
            dataSources,
            dataSourceNames,
            aiProvider: document.getElementById('settingsAiProvider')?.value || 'openai',
            aiModel: document.getElementById('settingsAiModel')?.value?.trim() || '',
            aiApiKey: document.getElementById('settingsAiApiKey')?.value?.trim() || '',
            aiEndpoint: document.getElementById('settingsAiEndpoint')?.value?.trim() || '',
            todoistEnabled: document.getElementById('settingsTodoistEnabled')?.checked || false,
            todoistToken: nextTodoistToken,
            todoistAuthMode,
            todoistOAuthData: nextTodoistOAuthData,
            todoistLastCompletedSyncAt: todoistTokenChanged ? '' : (existing.todoistLastCompletedSyncAt || ''),
            defaultTimezone,
            uploadCapMb,
            gcalEnabled,
            gcalCalendarId: document.getElementById('settingsGcalCalendarId')?.value || '',
            gcalAccessToken: gcalEnabled ? (existing.gcalAccessToken || '') : '',
            gcalUserEmail: gcalEnabled ? (existing.gcalUserEmail || '') : ''
        };

        PetTracker.Settings.set(settings);
        PetTracker.UI.toast('Settings saved', 'success');
        PetTracker.UI.closeModal('settingsModal');
    },

    inferDefaultTimezone: () => {
        const input = document.getElementById('settingsDefaultTimezone');
        if (input) input.value = PetTracker.UI.currentTimezone();
        PetTracker.UI.toast('Timezone inferred from this browser', 'success', 1600);
    },

    /**
     * Test Notion connection
     * FIX #14: Use centralized token resolution
     */
    testConnection: async () => {
        const workerUrl = document.getElementById('settingsWorkerUrl')?.value?.trim();
        const notionToken = document.getElementById('settingsNotionToken')?.value?.trim();
        const proxyToken = document.getElementById('settingsProxyToken')?.value?.trim();
        const existing = PetTracker.Settings.get();
        const existingOAuthToken = existing.notionOAuthData?.access_token || '';
        const usingOAuthToken = !!existingOAuthToken && notionToken === existingOAuthToken;

        if (document.getElementById('settingsUseProxy').checked && !workerUrl) {
            PetTracker.UI.toast('Please enter a proxy Worker URL or turn off the API proxy', 'error');
            return;
        }

        // Save temporarily for API call
        PetTracker.Settings.set({
            useProxy: document.getElementById('settingsUseProxy').checked,
            workerUrl,
            notionToken,
            proxyToken,
            authMode: usingOAuthToken ? 'oauth' : (notionToken ? 'token' : existing.authMode),
            notionOAuthData: usingOAuthToken ? existing.notionOAuthData : (notionToken ? null : existing.notionOAuthData)
        });

        // FIX #14: Use centralized token helper (supports both direct token and OAuth)
        const effectiveToken = PetTracker.API.getEffectiveToken();
        if (!effectiveToken) {
            PetTracker.UI.toast('Please enter Notion token or connect via OAuth', 'error');
            return;
        }

        try {
            PetTracker.UI.showLoading('Testing connection...');
            const user = await PetTracker.API.verifyConnection();
            PetTracker.UI.hideLoading();
            PetTracker.UI.toast(`Connected as ${user?.name || 'User'}`, 'success');
        } catch (e) {
            PetTracker.UI.hideLoading();
            PetTracker.UI.toast('Connection failed: ' + e.message, 'error');
        }
    },

    /**
     * Scan for data sources (databases) in Notion
     */
    scanDataSources: async () => {
        const settings = PetTracker.Settings.get();
        // FIX #14: Use centralized token resolution
        const effectiveToken = PetTracker.API.getEffectiveToken();
        if (!PetTracker.API.transportReady(settings) || !effectiveToken) {
            PetTracker.UI.toast('Configure connection first', 'error');
            return;
        }

        try {
            PetTracker.UI.showLoading('Scanning data sources...');

            // List all data sources using paginated search (like ghostink)
            const dataSources = await PetTracker.API.listDatabases();

            if (dataSources.length === 0) {
                PetTracker.UI.hideLoading();
                PetTracker.UI.toast('No databases found. Share databases with your integration.', 'warning');
                return;
            }

            // Build database options with property info for smart matching
            const dbOptions = dataSources.map(ds => ({
                id: ds.id,
                name: ds.title?.[0]?.plain_text || ds.name || 'Untitled',
                properties: Object.keys(ds.properties || {})
            }));

            // Required properties aligned to actual write contract
            // Optional relation/media fields are supported when present, but not required for mapping.
            // End Date is represented via Start Date date-range end.
            const requiredProps = {
                'Pets': [
                    'Name', 'Species', 'Breed', 'Sex', 'Birth Date', 'Adoption Date', 'Status',
                    'Microchip ID', 'Tags', 'Notes',
                    'Target Weight Min', 'Target Weight Max', 'Weight Unit', 'Color', 'Is Primary',
                    'Photo'
                ],
                'Events': [
                    'Title', 'Pet(s)', 'Event Type', 'Start Date', 'Status',
                    'Severity Level', 'Value', 'Unit', 'Duration', 'Notes', 'Tags',
                    'Media',
                    'Source', 'Provider', 'Cost', 'Cost Category', 'Cost Currency',
                    'Todoist Task ID', 'Google Calendar Event ID', 'Client Updated At'
                ],
                'EventTypes': [
                    'Name', 'Category', 'Tracking Mode', 'Uses Severity', 'Default Scale',
                    'Default Color', 'Default Icon', 'Default Tags', 'Allow Attachments',
                    'Default Value Kind', 'Default Unit', 'Correlation Group', 'Is Recurring',
                    'Schedule Type', 'Interval Value', 'Interval Unit', 'Anchor Date', 'Due Time',
                    'Time of Day Preference', 'Timezone', 'Window Before', 'Window After', 'End Date',
                    'End After Occurrences', 'Next Due', 'Todoist Sync', 'Todoist Project',
                    'Todoist Section', 'Todoist Labels', 'Todoist Lead Time', 'Default Dose', 'Default Route',
                    'Needs Setup', 'Active', 'Active Start', 'Active End', 'Related Pets'
                ],
                'Scales': ['Name', 'Value Type', 'Unit', 'Notes'],
                'ScaleLevels': ['Name', 'Scale', 'Order', 'Color', 'Numeric Value', 'Description'],
                'Contacts': ['Name', 'Role', 'Phone', 'Email', 'Address', 'Notes', 'Related Pets']
            };
            App.requiredSchemaProps = requiredProps;

            const storeKeyMap = {
                'Pets': 'pets',
                'Events': 'events',
                'EventTypes': 'eventTypes',
                'Contacts': 'contacts',
                'Scales': 'scales',
                'ScaleLevels': 'scaleLevels'
            };

            // Populate mapping dropdowns
            const dsContainer = document.getElementById('dataSourceMapping');
            if (dsContainer) {
                dsContainer.classList.remove('hidden');

                ['Pets', 'Events', 'EventTypes', 'Contacts', 'Scales', 'ScaleLevels'].forEach(key => {
                    const el = document.getElementById(`dsMap${key}`);
                    if (!el) return;

                    const storeKey = storeKeyMap[key];
                    const savedId = settings.dataSources?.[storeKey];
                    const props = requiredProps[key] || [];

                    // Filter to matching databases - ALL required props must be present
                    const matchingDbs = dbOptions.filter(db => {
                        return props.every(prop =>
                            db.properties.some(p => p.toLowerCase() === prop.toLowerCase())
                        );
                    });

                    // Build options HTML
                    let optionsHtml = '<option value="">Select...</option>';

                    // Add matching databases
                    matchingDbs.forEach(db => {
                        const selected = db.id === savedId ? 'selected' : '';
                        optionsHtml += `<option value="${db.id}" ${selected}>${PetTracker.UI.escapeHtml(db.name)}</option>`;
                    });

                    // If saved DB not in matching list, add it separately
                    if (savedId && !matchingDbs.some(db => db.id === savedId)) {
                        const savedDb = dbOptions.find(db => db.id === savedId);
                        const savedName = savedDb?.name || settings.dataSourceNames?.[storeKey] || `(Saved: ${savedId.slice(0, 8)}...)`;
                        optionsHtml += `<option value="${savedId}" selected>${PetTracker.UI.escapeHtml(savedName)}</option>`;
                    }

                    el.innerHTML = optionsHtml;
                });
            }

            // Populate schema status summary for the currently selected mappings.
            const schemaWrap = document.getElementById('schemaStatus');
            const schemaList = document.getElementById('schemaStatusList');
            if (schemaWrap && schemaList) {
                const rows = ['Pets', 'Events', 'EventTypes', 'Contacts', 'Scales', 'ScaleLevels'].map(key => {
                    const selectEl = document.getElementById(`dsMap${key}`);
                    const selectedId = selectEl?.value || '';
                    if (!selectedId) {
                        return `
                            <div class="text-xs border border-oatmeal p-2">
                                <span class="font-mono uppercase text-earth-metal">${key}</span>
                                <span class="ml-2 text-muted-pink">Not mapped</span>
                            </div>
                        `;
                    }

                    const db = dbOptions.find(d => d.id === selectedId);
                    const props = requiredProps[key] || [];
                    const missing = props.filter(prop =>
                        !db?.properties?.some(p => p.toLowerCase() === prop.toLowerCase())
                    );
                    const ok = missing.length === 0;

                    const repairable = App.getRepairableSchemaProps(key, missing);
                    return `
                        <div class="text-xs border border-oatmeal p-2">
                            <div class="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-1">
                                <span class="font-mono uppercase text-earth-metal">${key}</span>
                                <div class="flex items-center gap-2">
                                    <span class="${ok ? 'text-dull-purple' : 'text-muted-pink'}">${ok ? 'OK' : `Missing ${missing.length}`}</span>
                                    ${repairable.length ? `<button type="button" onclick="App.repairSchema('${key}')" class="btn-secondary px-2 py-1 font-mono text-[10px] uppercase">Add Missing</button>` : ''}
                                </div>
                            </div>
                            ${ok ? '' : `<p class="mt-1 text-earth-metal">Missing: ${PetTracker.UI.escapeHtml(missing.slice(0, 4).join(', '))}${missing.length > 4 ? '...' : ''}</p>`}
                            ${repairable.length && repairable.length < missing.length ? `<p class="mt-1 text-earth-metal">Auto-repair skips relation/title fields.</p>` : ''}
                        </div>
                    `;
                }).join('');
                schemaList.innerHTML = rows;
                schemaWrap.classList.remove('hidden');
            }

            PetTracker.UI.hideLoading();
            PetTracker.UI.toast(`Found ${dataSources.length} databases`, 'success');

        } catch (e) {
            PetTracker.UI.hideLoading();
            PetTracker.UI.toast('Scan failed: ' + e.message, 'error');
        }
    },

    getSchemaPropertyDefinition: (storeLabel, propName) => {
        const richText = () => ({ rich_text: {} });
        const number = () => ({ number: {} });
        const select = () => ({ select: {} });
        const multiSelect = () => ({ multi_select: {} });
        const checkbox = () => ({ checkbox: {} });
        const date = () => ({ date: {} });
        const files = () => ({ files: {} });

        const textProps = new Set([
            'Breed', 'Microchip ID', 'Notes', 'Color', 'Default Icon', 'Due Time',
            'Timezone', 'Todoist Project', 'Todoist Section', 'Todoist Labels',
            'Default Dose', 'Phone', 'Email', 'Address', 'Description'
        ]);
        const numberProps = new Set([
            'Target Weight Min', 'Target Weight Max', 'Value', 'Duration',
            'Cost', 'Interval Value', 'Window Before', 'Window After', 'End After Occurrences',
            'Todoist Lead Time', 'Order', 'Numeric Value'
        ]);
        const selectProps = new Set([
            'Species', 'Sex', 'Status', 'Weight Unit', 'Unit', 'Source', 'Cost Category',
            'Cost Currency', 'Category', 'Tracking Mode', 'Default Color', 'Default Value Kind',
            'Default Unit', 'Correlation Group', 'Schedule Type', 'Interval Unit',
            'Time of Day Preference', 'Default Route', 'Value Type', 'Role'
        ]);
        const checkboxProps = new Set(['Is Primary', 'Uses Severity', 'Allow Attachments', 'Is Recurring', 'Todoist Sync', 'Needs Setup', 'Active']);
        const dateProps = new Set(['Birth Date', 'Adoption Date', 'Start Date', 'Client Updated At', 'Anchor Date', 'Next Due', 'End Date', 'Active Start', 'Active End']);
        const multiProps = new Set(['Tags', 'Default Tags']);
        const fileProps = new Set(['Photo', 'Media']);

        if (textProps.has(propName)) return richText();
        if (numberProps.has(propName)) return number();
        if (selectProps.has(propName)) return select();
        if (checkboxProps.has(propName)) return checkbox();
        if (dateProps.has(propName)) return date();
        if (multiProps.has(propName)) return multiSelect();
        if (fileProps.has(propName)) return files();
        return null;
    },

    getRepairableSchemaProps: (storeLabel, missingProps) => {
        return (missingProps || [])
            .map(name => ({ name, definition: App.getSchemaPropertyDefinition(storeLabel, name) }))
            .filter(item => !!item.definition);
    },

    repairSchema: async (storeLabel) => {
        const selectEl = document.getElementById(`dsMap${storeLabel}`);
        const dataSourceId = selectEl?.value || '';
        if (!dataSourceId) {
            PetTracker.UI.toast('Map the data source first', 'error');
            return;
        }

        try {
            PetTracker.UI.showLoading('Checking schema...');
            const ds = await PetTracker.API.getDataSource(dataSourceId);
            const required = App.requiredSchemaProps?.[storeLabel] || [];
            const existingNames = Object.keys(ds.properties || {}).map(p => p.toLowerCase());
            const missing = required.filter(prop => !existingNames.includes(prop.toLowerCase()));
            const repairable = App.getRepairableSchemaProps(storeLabel, missing);
            if (repairable.length === 0) {
                PetTracker.UI.hideLoading();
                PetTracker.UI.toast('No safe additive properties to add', 'info');
                return;
            }

            const properties = {};
            repairable.forEach(item => {
                properties[item.name] = item.definition;
            });
            await PetTracker.API.request('PATCH', `/data_sources/${dataSourceId}`, { properties });
            PetTracker.UI.hideLoading();
            PetTracker.UI.toast(`Added ${repairable.length} missing propert${repairable.length === 1 ? 'y' : 'ies'}`, 'success');
            await App.scanDataSources();
        } catch (e) {
            PetTracker.UI.hideLoading();
            PetTracker.UI.toast('Schema repair failed: ' + e.message, 'error');
        }
    },

    // FIX #12: Sync queue management
    showSyncQueue: async () => {
        const container = document.getElementById('syncQueueContent');
        if (!container) return;

        const pending = await PetTracker.SyncQueue.getPending();
        const failed = await PetTracker.DB.query(PetTracker.STORES.SYNC_QUEUE, i => i.status === 'failed');
        const active = await PetTracker.DB.query(PetTracker.STORES.SYNC_QUEUE, i => i.status === 'processing');
        const allItems = [...active, ...pending, ...failed].sort((a, b) =>
            new Date(b.lastAttempt || b.createdAt || 0) - new Date(a.lastAttempt || a.createdAt || 0)
        );

        if (allItems.length === 0) {
            container.innerHTML = '<p class="text-earth-metal text-sm text-center py-4">Queue is empty</p>';
        } else {
            const hydrated = await Promise.all(allItems.map(item => App.hydrateSyncQueueItem(item)));
            const lastError = failed
                .slice()
                .sort((a, b) => new Date(b.lastAttempt || b.createdAt || 0) - new Date(a.lastAttempt || a.createdAt || 0))[0]?.error;
            container.innerHTML = `
                <div class="mb-3 p-3 border border-oatmeal bg-oatmeal/20">
                    <div class="flex flex-wrap gap-3 text-xs">
                        <span><span class="font-mono uppercase text-earth-metal">Pending</span> ${pending.length}</span>
                        <span><span class="font-mono uppercase text-earth-metal">Processing</span> ${active.length}</span>
                        <span><span class="font-mono uppercase text-earth-metal">Failed</span> ${failed.length}</span>
                    </div>
                    ${lastError ? `<p class="text-xs text-muted-pink mt-2"><span class="font-mono uppercase">Last Error</span> ${PetTracker.UI.escapeHtml(lastError)}</p>` : ''}
                </div>
                ${hydrated.map(({ item, label, notionId }) => `
                <div class="flex items-start gap-3 p-3 border border-oatmeal mb-2 ${item.status === 'failed' ? 'border-muted-pink bg-muted-pink/5' : ''}">
                    <div class="flex-1 min-w-0">
                        <p class="text-sm text-charcoal font-medium truncate">${PetTracker.UI.escapeHtml(item.type)} ${PetTracker.UI.escapeHtml(item.store)}</p>
                        <p class="text-xs text-earth-metal truncate">${PetTracker.UI.escapeHtml(item.status)} // ${item.retryCount || 0} retries // ${PetTracker.UI.escapeHtml(App.formatQueueDate(item.lastAttempt || item.createdAt))}</p>
                        <p class="text-xs text-charcoal truncate mt-1"><span class="font-mono uppercase text-earth-metal">Record</span> ${PetTracker.UI.escapeHtml(label)}</p>
                        ${item.error ? `<p class="text-xs text-muted-pink mt-1 break-words">${PetTracker.UI.escapeHtml(item.error)}</p>` : ''}
                        ${item.uncertainCreate ? `
                            <div class="mt-3 space-y-2">
                                <p class="text-xs text-charcoal">Check Notion for this record before sending another create.</p>
                                <label class="block text-xs">Existing Notion page link or ID
                                    <input id="createPage_${item.id}" value="${PetTracker.UI.escapeHtml(item.createdNotionId || '')}" class="w-full border border-oatmeal p-2 mt-1 text-charcoal bg-white-linen" />
                                </label>
                                <button onclick="App.resolveCreateFound('${item.id}')" class="btn-secondary px-3 py-2 text-xs">Use existing page</button>
                                <button onclick="App.resolveCreateAbsent('${item.id}')" class="btn-secondary px-3 py-2 text-xs">I checked; no page was created</button>
                            </div>
                        ` : ''}
                        ${notionId ? `<a href="${PetTracker.UI.escapeHtml(App.notionPageUrl(notionId))}" target="_blank" rel="noopener" class="text-xs text-dull-purple underline mt-1 inline-flex items-center gap-1"><i data-lucide="external-link" class="w-3 h-3"></i>Notion page</a>` : ''}
                    </div>
                    <div class="flex gap-1 flex-shrink-0">
                    ${!item.uncertainCreate && (item.status === 'failed' || item.status === 'pending') ? `
                        <button onclick="App.retryQueueItem('${item.id}')" class="p-1 text-earth-metal hover:text-dull-purple" title="Retry">
                            <i data-lucide="refresh-cw" class="w-4 h-4"></i>
                        </button>
                    ` : ''}
                    ${item.status === 'failed' ? `
                        <button onclick="App.dropQueueItem('${item.id}')" class="p-1 text-earth-metal hover:text-muted-pink" title="Drop">
                            <i data-lucide="trash-2" class="w-4 h-4"></i>
                        </button>
                    ` : ''}
                    </div>
                </div>
                `).join('')}
            `;
        }

        PetTracker.UI.openModal('syncQueueModal');
        if (window.lucide) lucide.createIcons();
    },

    hydrateSyncQueueItem: async (item) => {
        const storeMap = {
            pets: PetTracker.STORES.PETS,
            events: PetTracker.STORES.EVENTS,
            eventTypes: PetTracker.STORES.EVENT_TYPES,
            scales: PetTracker.STORES.SCALES,
            scaleLevels: PetTracker.STORES.SCALE_LEVELS,
            contacts: PetTracker.STORES.CONTACTS
        };
        const storeName = storeMap[item.store];
        const record = storeName ? await PetTracker.DB.get(storeName, item.recordId) : null;
        const data = item.data || {};
        const label = record?.name || record?.title || data.name || data.title || item.recordId || 'Unknown record';
        const notionId = record?.notionId || data.notionId || null;
        return { item, label, notionId };
    },

    notionPageUrl: (notionId) => {
        const clean = String(notionId || '').replace(/-/g, '');
        return `https://www.notion.so/${clean}`;
    },

    formatQueueDate: (value) => {
        if (!value) return 'not attempted';
        try {
            return new Date(value).toLocaleString();
        } catch (_) {
            return String(value);
        }
    },

    resolveCreateFound: async id => {
        try {
            await PetTracker.Sync.resolveCreate(id, { pageInput: document.getElementById(`createPage_${id}`)?.value });
            PetTracker.UI.toast('Existing page linked. Latest changes are queued.', 'success');
            await App.showSyncQueue();
            await PetTracker.Sync.updatePendingCount();
        } catch (error) {
            PetTracker.UI.toast(error.message, 'error');
        }
    },

    resolveCreateAbsent: id => {
        PetTracker.UI.confirm('Only continue if you checked Notion and no page was created. The next sync can create a new page. If the record was deleted locally, it will stay deleted.', async () => {
            try {
                await PetTracker.Sync.resolveCreate(id, { confirmedAbsent: true });
                PetTracker.UI.toast('Create outcome resolved.', 'success');
                await App.showSyncQueue();
                await PetTracker.Sync.updatePendingCount();
            } catch (error) {
                PetTracker.UI.toast(error.message, 'error');
            }
        });
    },

    retryQueueItem: async (id) => {
        const item = await PetTracker.DB.get(PetTracker.STORES.SYNC_QUEUE, id);
        if (item) {
            if (item.uncertainCreate) {
                PetTracker.UI.toast('Create outcome unknown. Check Notion before retrying this item.', 'warning');
                return;
            }
            item.status = 'pending';
            item.retryCount = 0;
            await PetTracker.DB.put(PetTracker.STORES.SYNC_QUEUE, item);
            PetTracker.UI.toast('Queued for retry', 'success');
            App.showSyncQueue();
            PetTracker.Sync?.updatePendingCount();
        }
    },

    dropQueueItem: async (id) => {
        await PetTracker.DB.delete(PetTracker.STORES.SYNC_QUEUE, id);
        PetTracker.UI.toast('Dropped', 'info');
        App.showSyncQueue();
        PetTracker.Sync?.updatePendingCount();
    },

    retryAllFailed: async () => {
        await PetTracker.SyncQueue.resetFailed();
        PetTracker.UI.toast('Retryable items queued. Unknown create outcomes still need review.', 'info');
        App.showSyncQueue();
        PetTracker.Sync?.updatePendingCount();
    },

    dropAllFailed: async () => {
        const failed = await PetTracker.DB.query(PetTracker.STORES.SYNC_QUEUE, i => i.status === 'failed');
        for (const item of failed) {
            await PetTracker.DB.delete(PetTracker.STORES.SYNC_QUEUE, item.id);
        }
        PetTracker.UI.toast('All failed items dropped', 'info');
        App.showSyncQueue();
        PetTracker.Sync?.updatePendingCount();
    },

    /**
     * Toggle AI endpoint field visibility
     */
    toggleAiEndpoint: () => {
        const provider = document.getElementById('settingsAiProvider')?.value;
        const endpointField = document.getElementById('aiEndpointField');
        if (endpointField) {
            endpointField.classList.toggle('hidden', provider !== 'custom');
        }
    },

    /**
     * Start Google Calendar OAuth
     */
    startGoogleOAuth: () => {
        const workerUrl = PetTracker.Settings.get().workerUrl;
        if (!workerUrl) {
            PetTracker.UI.toast('Configure Worker URL first', 'error');
            return;
        }

        const returnUrl = encodeURIComponent(new URL('index.html', window.location.href).toString());
        window.location.href = `https://notion-oauth-handler.mimansa-jaiswal.workers.dev/gcal/auth?from=${returnUrl}`;
    },

    /**
     * Update Google Calendar UI state
     */
    updateGcalUI: () => {
        const settings = PetTracker.Settings.get();
        const statusEl = document.getElementById('gcalConnectionStatus');
        const selectSection = document.getElementById('gcalCalendarSelect');
        const disconnectSection = document.getElementById('gcalDisconnectSection');

        if (settings.gcalAccessToken) {
            if (statusEl) {
                statusEl.textContent = settings.gcalUserEmail
                    ? `Connected as ${settings.gcalUserEmail}`
                    : 'Connected';
                statusEl.classList.add('text-dull-purple');
            }
            if (selectSection) selectSection.classList.remove('hidden');
            if (disconnectSection) disconnectSection.classList.remove('hidden');
        } else {
            if (statusEl) {
                statusEl.textContent = 'Not connected';
                statusEl.classList.remove('text-dull-purple');
            }
            if (selectSection) selectSection.classList.add('hidden');
            if (disconnectSection) disconnectSection.classList.add('hidden');
        }
    },

    /**
     * Disconnect Google Calendar
     */
    disconnectGoogleCalendar: () => {
        PetTracker.UI.confirm(
            'Disconnect Google Calendar? Events will no longer sync.',
            () => {
                PetTracker.Settings.set({
                    gcalEnabled: false,
                    gcalAccessToken: '',
                    gcalCalendarId: '',
                    gcalUserEmail: ''
                });
                App.updateGcalUI();
                PetTracker.UI.toast('Google Calendar disconnected', 'success');
            }
        );
    }
};

// Initialize on DOM ready
document.addEventListener('DOMContentLoaded', App.init);

// Export
window.PetTracker = window.PetTracker || {};
window.PetTracker.App = App;
