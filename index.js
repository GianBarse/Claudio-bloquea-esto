import { tags, tag_map } from '/scripts/tags.js';

const MODULE = 'tag_lock';
const ctx = () => SillyTavern.getContext();

// ---------- Ajustes / estado ----------
// locks: { [tagId]: { until: timestamp, salt: string, hash: string|null } }

function getSettings() {
    const { extensionSettings } = ctx();
    if (!extensionSettings[MODULE]) extensionSettings[MODULE] = {};
    extensionSettings[MODULE].locks ??= {};
    return extensionSettings[MODULE];
}

function save() {
    ctx().saveSettingsDebounced();
}

/** Devuelve el bloqueo normalizado (soporta el formato viejo: solo timestamp). */
function getLock(tagId) {
    const raw = getSettings().locks[tagId];
    if (raw === undefined) return null;
    if (typeof raw === 'number') return { until: raw, salt: '', hash: null };
    return raw;
}

/** Hash simple (cyrb53) con sal. Es fricción, no seguridad real. */
function hashPin(pin, salt) {
    const str = `${salt}:${pin}`;
    let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
    for (let i = 0; i < str.length; i++) {
        const ch = str.charCodeAt(i);
        h1 = Math.imul(h1 ^ ch, 2654435761);
        h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16);
}

function randomSalt() {
    return Math.random().toString(36).slice(2) + Date.now().toString(36);
}

/** Elimina los bloqueos vencidos. Devuelve true si cambió algo. */
function cleanExpired() {
    const s = getSettings();
    const now = Date.now();
    let changed = false;
    for (const id of Object.keys(s.locks)) {
        if (getLock(id).until <= now) {
            delete s.locks[id];
            changed = true;
        }
    }
    if (changed) save();
    return changed;
}

function blockedAvatars() {
    cleanExpired();
    const locked = new Set(Object.keys(getSettings().locks));
    const out = new Set();
    if (!locked.size) return out;
    for (const [avatar, ids] of Object.entries(tag_map)) {
        if (ids.some(id => locked.has(id))) out.add(avatar);
    }
    return out;
}

// ---------- Ocultar / bloquear ----------

function avatarOf(el) {
    const chid = el.getAttribute('chid') ?? el.dataset.chid;
    const char = chid != null ? ctx().characters[Number(chid)] : null;
    return char?.avatar ?? el.dataset.avatar ?? null;
}

function applyHiding() {
    const blocked = blockedAvatars();
    document.querySelectorAll('.character_select, .recentChat').forEach(el => {
        const av = avatarOf(el);
        el.classList.toggle('tag-lock-hidden', !!av && blocked.has(av));
    });
}

function guardCurrentChat() {
    const { characterId, characters, groupId } = ctx();
    if (groupId || characterId === undefined || characterId === null) return;
    const char = characters[characterId];
    if (char && blockedAvatars().has(char.avatar)) {
        toastr.warning('Este personaje pertenece a un tag bloqueado.', 'Tag Lock');
        $('#option_close_chat').trigger('click');
    }
}

document.addEventListener('click', (e) => {
    const el = e.target.closest?.('.character_select, .recentChat');
    if (!el) return;
    const av = avatarOf(el);
    if (av && blockedAvatars().has(av)) {
        e.preventDefault();
        e.stopImmediatePropagation();
        toastr.warning('Este personaje está bloqueado por tag.', 'Tag Lock');
    }
}, true);

// ---------- Panel de ajustes ----------

function esc(text) {
    return $('<div>').text(text).html();
}

function formatRemaining(ms) {
    const totalMin = Math.max(1, Math.ceil(ms / 60000));
    const d = Math.floor(totalMin / 1440);
    const h = Math.floor((totalMin % 1440) / 60);
    const m = totalMin % 60;
    return [d && `${d} d`, h && `${h} h`, (m || (!d && !h)) && `${m} min`].filter(Boolean).join(' ');
}

function renderPanel() {
    const box = $('#tag_lock_content');
    if (!box.length) return;
    cleanExpired();

    const locks = getSettings().locks;
    const options = [...tags]
        .sort((a, b) => a.name.localeCompare(b.name))
        .map(t => `<option value="${esc(t.id)}">${esc(t.name)}</option>`)
        .join('');

    const items = Object.keys(locks).map(id => {
        const lock = getLock(id);
        const tag = tags.find(t => t.id === id);
        return `<div class="tag-lock-item">
            <span><b>${esc(tag?.name ?? id)}</b> — quedan ${formatRemaining(lock.until - Date.now())}</span>
            <div class="menu_button menu_button_icon tag-lock-unlock" data-id="${esc(id)}">Desbloquear</div>
        </div>`;
    }).join('') || '<div class="tag-lock-empty">No hay tags bloqueados.</div>';

    box.html(`
        <div class="tag-lock-row">
            <select id="tag_lock_tag">${options}</select>
        </div>
        <div class="tag-lock-row">
            <input id="tag_lock_amount" class="text_pole" type="number" min="1" value="24">
            <select id="tag_lock_unit">
                <option value="60000">minutos</option>
                <option value="3600000" selected>horas</option>
                <option value="86400000">días</option>
            </select>
        </div>
        <div class="tag-lock-row">
            <input id="tag_lock_pin" class="text_pole" type="password" inputmode="numeric" maxlength="12" placeholder="Contraseña numérica (mín. 4 dígitos)" autocomplete="off">
        </div>
        <div class="tag-lock-row">
            <input id="tag_lock_pin2" class="text_pole" type="password" inputmode="numeric" maxlength="12" placeholder="Repetir contraseña" autocomplete="off">
            <div id="tag_lock_add" class="menu_button">Bloquear</div>
        </div>
        <small>Para desbloquear antes de tiempo vas a necesitar esta contraseña. Si la olvidás, solo queda esperar a que venza.</small>
        <hr>
        <div id="tag_lock_list">${items}</div>
    `);
}

async function askPin() {
    const { callGenericPopup, POPUP_TYPE } = ctx();
    if (callGenericPopup && POPUP_TYPE) {
        const res = await callGenericPopup('Ingresá la contraseña para desbloquear:', POPUP_TYPE.INPUT, '');
        return typeof res === 'string' ? res : null;
    }
    return window.prompt('Ingresá la contraseña para desbloquear:');
}

function setupPanel() {
    $('#extensions_settings2').append(`
        <div class="tag-lock-settings">
            <div class="inline-drawer">
                <div class="inline-drawer-toggle inline-drawer-header">
                    <b>Tag Lock</b>
                    <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
                </div>
                <div class="inline-drawer-content">
                    <div id="tag_lock_content"></div>
                </div>
            </div>
        </div>
    `);

    $(document).on('click', '#tag_lock_add', () => {
        const tagId = String($('#tag_lock_tag').val() ?? '');
        const amount = Number($('#tag_lock_amount').val());
        const unit = Number($('#tag_lock_unit').val());
        const pin = String($('#tag_lock_pin').val()).trim();
        const pin2 = String($('#tag_lock_pin2').val()).trim();

        if (!tagId || !(amount > 0)) {
            toastr.error('Elegí un tag y una duración válida.', 'Tag Lock');
            return;
        }
        if (getLock(tagId)) {
            toastr.error('Ese tag ya está bloqueado. Desbloquealo primero.', 'Tag Lock');
            return;
        }
        if (!/^\d{4,12}$/.test(pin)) {
            toastr.error('La contraseña debe ser numérica, de 4 a 12 dígitos.', 'Tag Lock');
            return;
        }
        if (pin !== pin2) {
            toastr.error('Las contraseñas no coinciden.', 'Tag Lock');
            return;
        }

        const salt = randomSalt();
        getSettings().locks[tagId] = {
            until: Date.now() + amount * unit,
            salt,
            hash: hashPin(pin, salt),
        };
        save();
        renderPanel();
        applyHiding();
        guardCurrentChat();
        toastr.success('Tag bloqueado.', 'Tag Lock');
    });

    $(document).on('click', '.tag-lock-unlock', async function () {
        const id = String($(this).attr('data-id'));
        const lock = getLock(id);
        if (!lock) return;

        if (lock.hash) {
            const entered = await askPin();
            if (entered === null) return;
            if (hashPin(String(entered).trim(), lock.salt) !== lock.hash) {
                toastr.error('Contraseña incorrecta.', 'Tag Lock');
                return;
            }
        }
        delete getSettings().locks[id];
        save();
        renderPanel();
        applyHiding();
        toastr.success('Tag desbloqueado.', 'Tag Lock');
    });

    $(document).on('click', '.tag-lock-settings .inline-drawer-toggle', renderPanel);

    renderPanel();
}

// ---------- Init ----------

jQuery(() => {
    setupPanel();
    applyHiding();

    const { eventSource, event_types } = ctx();
    eventSource.on(event_types.CHAT_CHANGED, () => {
        applyHiding();
        guardCurrentChat();
    });

    let timer = null;
    new MutationObserver(() => {
        clearTimeout(timer);
        timer = setTimeout(applyHiding, 50);
    }).observe(document.body, { childList: true, subtree: true });

    setInterval(() => {
        if (cleanExpired()) {
            applyHiding();
            renderPanel();
        }
    }, 30000);
});
