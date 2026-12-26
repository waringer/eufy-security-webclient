/**
 * Configuration Dialog
 *
 * Shows the server configuration in sections, checks the input and sends only the changed options.
 *
 * Dependencies: main.js (restPostConfig, setDebugMode, debugMode), ui.js
 */

// What saving a changed option does besides storing it (shown in the footer)
const CONFIG_EFFECTS = {
    eufy: 'Saving reconnects to the Eufy cloud.',
    video: 'Saving restarts a running video.'
};

/**
 * Fields of the dialog. The checks repeat the rules of the server (utils.js, rest.js), which has the last word.
 * - key: option of the server configuration; a dot separates the subfields of EUFY_CONFIG
 * - id: input element, its section is the one around it in index.html
 * - fallback: shown when the server does not send the option
 * - effect: key of CONFIG_EFFECTS
 * - check(value): error message or undefined
 * - scale: select of common sizes with a text input "<id>-custom" for everything else
 * - range: slider whose value is shown in the element "<id>-value"
 * - read(): only for inputs that are not a plain value or checkbox
 * - local: setting of this browser, never sent to the server
 */
const configFields = [
    { key: 'EUFY_CONFIG.username', id: 'config-eufy-username', effect: 'eufy' },
    // The server never sends the password; an empty field leaves it unchanged
    { key: 'EUFY_CONFIG.password', id: 'config-eufy-password', effect: 'eufy' },
    {
        key: 'EUFY_CONFIG.country', id: 'config-eufy-country', fallback: 'DE', effect: 'eufy',
        read: () => document.getElementById('config-eufy-country').value.trim().toUpperCase(),
        check: (value) => /^[A-Z]{2}$/.test(value) ? undefined : 'Enter two letters, e.g. DE'
    },
    {
        key: 'VIDEO_SCALE', id: 'config-video-scale', effect: 'video', scale: true,
        check: (value) => uiConfigCheckScale('config-video-scale', value)
    },
    { key: 'TRANSCODING_CRF', id: 'config-transcoding-crf', fallback: '23', effect: 'video', range: true },
    { key: 'HWACCEL', id: 'config-hwaccel', fallback: 'none', effect: 'video' },
    { key: 'TRANSCODING_PRESET', id: 'config-transcoding-preset', fallback: 'ultrafast', effect: 'video', softwareOnly: true },
    {
        key: 'FFMPEG_THREADS', id: 'config-ffmpeg-threads', effect: 'video', softwareOnly: true,
        check: (value) => uiConfigCheckNumber(value, 0, 64)
    },
    { key: 'LIVE_MAX_MINUTES', id: 'config-live-max-minutes', check: (value) => uiConfigCheckNumber(value, 0, 1440) },
    { key: 'FFMPEG_SHORT_KEYFRAMES', id: 'config-short-keyframes', effect: 'video' },
    {
        key: 'RECORDING_SCALE', id: 'config-recording-scale', scale: true,
        check: (value) => uiConfigCheckScale('config-recording-scale', value)
    },
    { key: 'RECORDING_CRF', id: 'config-recording-crf', fallback: '23', range: true },
    { key: 'RECORDING_HWACCEL', id: 'config-recording-hwaccel', fallback: 'none' },
    { key: 'RECORDING_PRESET', id: 'config-recording-preset', fallback: 'veryfast' },   // also used when VAAPI fails: never disabled
    { key: 'CACHE_MAX_MB', id: 'config-cache-max-mb', check: (value) => uiConfigCheckNumber(value, 100, 1000000) },
    { key: 'LOG_LEVEL', id: 'config-log-level', fallback: 2 },
    { key: 'FFMPEG_LOG_LEVEL', id: 'config-ffmpeg-log-level', fallback: 'warning', effect: 'video' },
    { key: 'SDK_LOG_LEVEL', id: 'config-sdk-log-level', fallback: 'off' },
    { key: 'debugMode', id: 'config-debug-mode', local: true }
];

let configBaseline = new Map();   // field key -> value when the dialog was opened
let configHints = new Map();      // field key -> hint text of the HTML
let configSaving = false;

// ============================================================================
// Fields
// ============================================================================

/**
 * Error message if the text is not a whole number within the limits
 */
function uiConfigCheckNumber(value, min, max) {
    const valid = /^\d+$/.test(value) && Number(value) >= min && Number(value) <= max;
    return valid ? undefined : `Enter a whole number from ${min} to ${max}`;
}

/**
 * Resolution: the select offers common sizes, everything else is entered as text
 * @param {string} id - Id of the select
 */
function uiConfigReadScale(id) {
    const select = document.getElementById(id);
    return select.value === 'custom' ? document.getElementById(`${id}-custom`).value.trim() : select.value;
}

function uiConfigCheckScale(id, value) {
    const custom = document.getElementById(id).value === 'custom';
    return (value || !custom) && /^(-?\d{1,5}(:-?\d{1,5})?)?$/.test(value) ? undefined : 'Enter width:height, e.g. 1280:-2';
}

function uiConfigWriteScale(id, value) {
    const select = document.getElementById(id);
    const isListed = [...select.options].some(option => option.value === value && value !== 'custom');
    select.value = isListed ? value : 'custom';
    document.getElementById(`${id}-custom`).value = value;
}

/**
 * Current value of a field
 * @param {Object} field - Entry of configFields
 * @returns {string|boolean}
 */
function uiConfigRead(field) {
    if (field.read) return field.read();
    if (field.scale) return uiConfigReadScale(field.id);
    const input = document.getElementById(field.id);
    return input.type === 'checkbox' ? input.checked : input.value;
}

/**
 * Put a value into a field
 * @param {Object} field - Entry of configFields
 * @param {*} value - Value of the configuration
 */
function uiConfigWrite(field, value) {
    if (field.scale) return uiConfigWriteScale(field.id, String(value));
    const input = document.getElementById(field.id);
    if (input.type === 'checkbox') input.checked = value === true;
    else input.value = String(value);
}

/**
 * Fields with unsaved changes. Disabled ones do not count, their value has no effect.
 * @returns {Object[]} Entries of configFields
 */
function uiConfigChangedFields() {
    return configFields.filter(field =>
        !document.getElementById(field.id).disabled && uiConfigRead(field) !== configBaseline.get(field.key));
}

/**
 * Element that takes the input of a field right now
 */
function uiConfigInput(field) {
    const input = document.getElementById(field.id);
    return field.scale && input.value === 'custom' ? document.getElementById(`${field.id}-custom`) : input;
}

/**
 * Show or remove the error message of a field
 * @param {Object} field - Entry of configFields
 * @param {string} [message] - Error message, none = valid
 */
function uiConfigSetError(field, message) {
    const error = document.getElementById(`${field.id}-error`);
    error.textContent = message || '';
    error.hidden = !message;
    for (const input of error.parentElement.querySelectorAll('input, select')) input.removeAttribute('aria-invalid');
    if (message) uiConfigInput(field).setAttribute('aria-invalid', 'true');
}

/**
 * Check a field and show the result. Unchanged values are not checked, they are not sent either.
 * @param {Object} field - Entry of configFields
 * @returns {boolean} True if the value can be sent
 */
function uiConfigValidate(field) {
    const message = field.check && uiConfigChangedFields().includes(field) ? field.check(uiConfigRead(field)) : undefined;
    uiConfigSetError(field, message);
    return !message;
}

// ============================================================================
// Dialog
// ============================================================================

/**
 * Show one section of the dialog
 * @param {string} name - data-section of the section
 */
function uiConfigShowSection(name) {
    for (const section of document.querySelectorAll('.config-section')) section.hidden = section.dataset.section !== name;
    for (const button of document.querySelectorAll('#config-nav button')) {
        if (button.dataset.section === name) button.setAttribute('aria-current', 'true');
        else button.removeAttribute('aria-current');
    }
    document.getElementById('config-sections').scrollTop = 0;
}

/**
 * Show the first field with an error
 */
function uiConfigShowFirstError() {
    const field = configFields.find(entry => !document.getElementById(`${entry.id}-error`).hidden);
    if (!field) return;
    uiConfigShowSection(document.getElementById(field.id).closest('.config-section').dataset.section);
    uiConfigInput(field).focus();
}

/**
 * Text in the footer
 */
function uiConfigStatus(text, isError = false) {
    const status = document.getElementById('config-status');
    status.textContent = text;
    status.classList.toggle('error', isError);
}

/**
 * Switch the footer between the normal buttons and the question whether to discard the changes
 */
function uiConfigAskDiscard(ask) {
    document.getElementById('config-cancel-btn').hidden = ask;
    document.getElementById('config-save-btn').hidden = ask;
    document.getElementById('config-keep-btn').hidden = !ask;
    document.getElementById('config-discard-btn').hidden = !ask;
    if (ask) {
        uiConfigStatus('Discard the unsaved changes?');
        document.getElementById('config-keep-btn').focus();
    }
}

/**
 * Update everything that depends on the input: dependent fields, change marks and footer
 */
function uiConfigUpdate() {
    for (const { id, range, scale } of configFields) {
        if (range) document.getElementById(`${id}-value`).textContent = document.getElementById(id).value;
        if (scale) document.getElementById(`${id}-custom`).hidden = document.getElementById(id).value !== 'custom';
    }

    // Options of the software encoder
    const hardware = document.getElementById('config-hwaccel').value !== 'none';
    for (const field of configFields.filter(entry => entry.softwareOnly)) {
        document.getElementById(field.id).disabled = hardware;
        document.getElementById(`${field.id}-hint`).textContent = hardware ? 'No effect with hardware acceleration.' : configHints.get(field.key);
        if (hardware) uiConfigSetError(field);
    }

    const changed = uiConfigChangedFields();
    for (const button of document.querySelectorAll('#config-nav button')) {
        const section = document.querySelector(`.config-section[data-section="${button.dataset.section}"]`);
        const isChanged = changed.some(field => section.contains(document.getElementById(field.id)));
        button.classList.toggle('changed', isChanged);
        button.classList.toggle('invalid', !!section.querySelector('.config-error:not([hidden])'));
        button.title = isChanged ? 'Unsaved changes' : '';
    }

    uiConfigAskDiscard(false);
    document.getElementById('config-save-btn').disabled = configSaving || changed.length === 0;
    const effects = new Set(changed.map(field => CONFIG_EFFECTS[field.effect]).filter(Boolean));
    uiConfigStatus([...effects].join(' '));
}

/**
 * Hide or show the password as plain text
 */
function uiConfigShowPassword(show) {
    const button = document.getElementById('password-toggle-btn');
    document.getElementById('config-eufy-password').type = show ? 'text' : 'password';
    button.setAttribute('aria-pressed', String(show));
    button.title = show ? 'Hide password' : 'Show password';
    button.setAttribute('aria-label', button.title);
}

/**
 * Open the dialog with the current settings
 * @param {Object} config - Configuration of the server
 */
function uiConfigOpen(config) {
    const modal = document.getElementById('config-modal');
    if (!config || modal.open) return;

    configBaseline = new Map();
    for (const field of configFields) {
        const [name, subfield] = field.key.split('.');
        const saved = field.local ? debugMode : subfield ? config[name]?.[subfield] : config[name];
        uiConfigWrite(field, saved ?? field.fallback ?? '');
        configBaseline.set(field.key, uiConfigRead(field));
        uiConfigSetError(field);
    }
    document.getElementById('config-eufy-password').placeholder = config.EUFY_CONFIG?.passwordSet ? 'unchanged' : 'password';

    uiConfigShowPassword(false);
    uiConfigShowSection('account');
    uiConfigUpdate();
    modal.showModal();
    document.querySelector('#config-nav button').focus();
}

/**
 * Close the dialog; an entered password does not stay in the page
 */
function uiConfigClose() {
    document.getElementById('config-eufy-password').value = '';
    uiConfigShowPassword(false);
    document.getElementById('config-modal').close();
}

/**
 * Close the dialog; asks first if there are unsaved changes
 */
function uiConfigRequestClose() {
    if (configSaving) return;
    if (uiConfigChangedFields().length > 0) uiConfigAskDiscard(true);
    else uiConfigClose();
}

/**
 * Save the changed settings; the dialog stays open if one is not accepted
 */
async function uiConfigSave() {
    const changed = uiConfigChangedFields();
    if (configSaving || changed.length === 0) return;

    const invalid = changed.filter(field => !uiConfigValidate(field));
    uiConfigUpdate();
    if (invalid.length > 0) return uiConfigShowFirstError();

    const newConfig = {};
    for (const field of changed.filter(entry => !entry.local)) {
        const [name, subfield] = field.key.split('.');
        if (subfield) newConfig[name] = { ...newConfig[name], [subfield]: uiConfigRead(field) };
        else newConfig[name] = uiConfigRead(field);
    }
    const newDebugMode = document.getElementById('config-debug-mode').checked;

    if (Object.keys(newConfig).length > 0) {
        configSaving = true;
        uiConfigUpdate();
        uiConfigStatus('Saving…');
        const error = await restPostConfig(newConfig);
        configSaving = false;

        if (error) {
            // Mark the fields the server names, everything else is shown in the footer
            const refused = changed.filter(field => error.invalidFields.includes(field.key.split('.')[0]));
            for (const field of refused) uiConfigSetError(field, 'Not accepted by the server');
            uiConfigUpdate();
            uiConfigStatus(`Not saved: ${error.message}`, true);
            uiConfigShowFirstError();
            return;
        }
    }

    // Setting of this browser, only taken over together with the others
    if (newDebugMode !== debugMode) setDebugMode(newDebugMode);
    uiConfigClose();
}

/**
 * Register the event handlers of the dialog (once, from uiInit)
 */
function uiConfigInit() {
    const modal = document.getElementById('config-modal');
    const form = document.getElementById('config-form');
    const fieldOf = (element) => {
        const row = element.closest('.config-field');
        return row && configFields.find(field => field.key === row.dataset.field);
    };

    for (const field of configFields) {
        configHints.set(field.key, document.getElementById(`${field.id}-hint`).textContent);
    }

    // Errors appear when a field is left and disappear while typing
    form.addEventListener('input', (e) => {
        const field = fieldOf(e.target);
        if (field && !document.getElementById(`${field.id}-error`).hidden) uiConfigValidate(field);
        uiConfigUpdate();
    });
    form.addEventListener('change', (e) => {
        const field = fieldOf(e.target);
        // "Custom" was just selected: the text is still to be entered
        if (field && e.target.value !== 'custom') uiConfigValidate(field);
        uiConfigUpdate();
    });
    form.addEventListener('submit', (e) => {
        e.preventDefault();
        uiConfigSave();
    });

    document.getElementById('config-nav').addEventListener('click', (e) => {
        const button = e.target.closest('button');
        if (button) uiConfigShowSection(button.dataset.section);
    });
    document.getElementById('password-toggle-btn').addEventListener('click', (e) => {
        uiConfigShowPassword(e.currentTarget.getAttribute('aria-pressed') !== 'true');
    });

    document.getElementById('config-close-btn').addEventListener('click', uiConfigRequestClose);
    document.getElementById('config-cancel-btn').addEventListener('click', uiConfigRequestClose);
    document.getElementById('config-discard-btn').addEventListener('click', uiConfigClose);
    document.getElementById('config-keep-btn').addEventListener('click', () => {
        uiConfigUpdate();
        document.querySelector('#config-nav button[aria-current]').focus();
    });

    // Click beside the dialog; selecting text and releasing the mouse outside is not such a click
    let pressedOutside = false;
    modal.addEventListener('mousedown', (e) => { pressedOutside = e.target === modal; });
    modal.addEventListener('click', (e) => { if (e.target === modal && pressedOutside) uiConfigRequestClose(); });

    // The browser closes a dialog on a repeated Escape even if 'cancel' is prevented, so the key itself is caught
    modal.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape') return;
        e.preventDefault();
        uiConfigRequestClose();
    });
    modal.addEventListener('cancel', (e) => {
        e.preventDefault();
        uiConfigRequestClose();
    });
}
