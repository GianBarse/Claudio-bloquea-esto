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

function avatarsWithTag(tagId) {
    return Object.entries(tag_map)
        .filter(([, ids]) => ids.includes(tagId))
        .map(([avatar]) => avatar);
}

/**
 * Personajes bloqueados = los que tienen hoy un tag bloqueado
 * + los que lo tenían al momento de bloquear (así, sacarle el tag a una carta no la desbloquea).
 */
function blockedAvatars() {
    cleanExpired();
    const locks = getSettings().locks;
    const out = new Set();
    for (const id of Object.keys(locks)) {
        getLock(id).avatars?.forEach(av => out.add(av));
        avatarsWithTag(id).forEach(av => out.add(av));
    }
    return out;
}

// ---------- Vencimiento ----------
// Un solo temporizador, apuntado al próximo vencimiento (sin polling).

let expiryTimer = null;

function scheduleExpiry() {
    clearTimeout(expiryTimer);
    const ids = Object.keys(getSettings().locks);
    if (!ids.length) return;

    const next = Math.min(...ids.map(id => getLock(id).until));
    const delay = Math.min(Math.max(next - Date.now(), 0) + 500, 2 ** 31 - 1); // tope de setTimeout
    expiryTimer = setTimeout(() => {
        const expired = cleanExpired();
        applyHiding();
        if (expired) renderPanel();
        scheduleExpiry();
    }, delay);
}

// ---------- Ocultar / bloquear ----------

const HIDE = 'tag-lock-hidden';

/** Oculta/muestra un elemento con clase y también con estilo en línea. */
function setHidden(el, hide) {
    el.classList.toggle(HIDE, hide);
    if (hide) {
        el.style.setProperty('display', 'none', 'important');
        el.dataset.tlHidden = '1';
    } else if (el.dataset.tlHidden) {
        el.style.removeProperty('display');
        delete el.dataset.tlHidden;
    }
}
// Cartas de la lista, chats recientes, grupos y miembros de grupo
const SEL = '.character_select, .recentChat, .group_member, .group_select';

function avatarOf(el) {
    const chid = el.getAttribute('chid') ?? el.dataset.chid;
    if (chid != null && chid !== '') {
        if (!isNaN(Number(chid))) {
            const char = ctx().characters[Number(chid)];
            if (char) return char.avatar;
        } else {
            return chid; // algunas versiones guardan el avatar directamente
        }
    }
    if (el.dataset.avatar) return el.dataset.avatar;
    if (el.dataset.id) return el.dataset.id;
    // Respaldo: el avatar va en la URL de la imagen (…&file=nombre.png)
    const src = el.querySelector('img')?.getAttribute('src') ?? '';
    const m = src.match(/[?&]file=([^&]+)/);
    return m ? decodeURIComponent(m[1]) : null;
}

function groupHasBlocked(group, blocked) {
    return !!group?.members?.some(av => blocked.has(av));
}

function groupBlockedById(gid, blocked) {
    if (gid == null || gid === '') return false;
    const group = ctx().groups?.find(g => String(g.id) === String(gid));
    return groupHasBlocked(group, blocked);
}

function charBlocked(el, blocked) {
    const av = avatarOf(el);
    return !!av && blocked.has(av);
}

/**
 * Decide si un elemento debe ocultarse. Cada tipo de elemento usa SOLO su propia regla:
 * - cartas y miembros de grupo: por el avatar del personaje
 * - grupos: si alguno de sus miembros está bloqueado
 */
function isBlockedElement(el, blocked) {
    if (el.querySelector(SEL)) return false; // nunca ocultar contenedores
    if (el.matches('.character_select, .group_member')) {
        return charBlocked(el, blocked);
    }
    if (el.matches('.group_select')) {
        return groupBlockedById(el.getAttribute('grid') ?? el.dataset.grid, blocked);
    }
    if (el.matches('.recentChat')) {
        return el.dataset.group
            ? groupBlockedById(el.dataset.group, blocked)
            : charBlocked(el, blocked);
    }
    return false;
}

function applyHiding() {
    const blocked = blockedAvatars();
    document.querySelectorAll(SEL).forEach(el => {
        setHidden(el, isBlockedElement(el, blocked));
    });
}

function guardCurrentChat() {
    const { characterId, characters, groupId, groups } = ctx();
    const blocked = blockedAvatars();
    if (!blocked.size) return;

    let isBlocked = false;
    if (groupId) {
        const group = groups?.find(g => String(g.id) === String(groupId));
        isBlocked = groupHasBlocked(group, blocked);
    } else if (characterId !== undefined && characterId !== null) {
        const char = characters[characterId];
        isBlocked = !!char && blocked.has(char.avatar);
    }

    if (isBlocked) {
        toastr.warning('Este chat incluye un personaje de un tag bloqueado.', 'Tag Lock');
        $('#option_close_chat').trigger('click');
    }
}

// Intercepta clics sobre elementos bloqueados (por si se cuela alguno)
document.addEventListener('click', (e) => {
    const el = e.target.closest?.(SEL);
    if (!el) return;
    if (isBlockedElement(el, blockedAvatars())) {
        e.preventDefault();
        e.stopImmediatePropagation();
        toastr.warning('Este personaje está bloqueado por tag.', 'Tag Lock');
    }
}, true);

// Evita el menú de mantener presionado (Duplicate, Tag, etc.) y otros gestos sobre elementos bloqueados
['contextmenu', 'pointerdown', 'mousedown', 'mouseup', 'touchstart', 'touchend'].forEach(type => {
    document.addEventListener(type, (e) => {
        const el = e.target.closest?.(SEL);
        if (!el || !isBlockedElement(el, blockedAvatars())) return;
        e.stopImmediatePropagation();
        if (type === 'contextmenu') e.preventDefault();
    }, true);
});

// Menú contextual de edición masiva (mantener presionado): bloquea "Duplicate" y "Tag"
// si alguna de las cartas seleccionadas está bloqueada.
function selectedCharacterElements() {
    return [...document.querySelectorAll('#rm_print_characters_block .character_select')]
        .filter(el => el.classList.contains('character_selected')
            || el.querySelector('.bulk_select_checkbox:checked'));
}

document.addEventListener('click', (e) => {
    const item = e.target.closest?.('#character_context_menu_duplicate, #character_context_menu_tag');
    if (!item) return;
    const blocked = blockedAvatars();
    if (!blocked.size) return;
    if (selectedCharacterElements().some(el => isBlockedElement(el, blocked))) {
        e.preventDefault();
        e.stopImmediatePropagation();
        document.getElementById('character_context_menu')?.classList.add('hidden');
        toastr.warning('Hay personajes bloqueados en la selección.', 'Tag Lock');
    }
}, true);

// ---------- Diagnóstico ----------

async function showDiagnostics() {
    const { characters, callGenericPopup, POPUP_TYPE } = ctx();
    const locks = getSettings().locks;
    const blocked = blockedAvatars();
    const attrs = (el) => [...el.attributes].map(a => a.name).join(', ');
    const L = [];

    L.push(`tags: ${tags.length} | entradas tag_map: ${Object.keys(tag_map).length} | personajes: ${characters.length}`);
    L.push(`bloqueos activos: ${Object.keys(locks).length} | personajes bloqueados: ${blocked.size}`);
    for (const id of Object.keys(locks)) {
        const lock = getLock(id);
        L.push(`- tag "${tagById(id)?.name ?? id}": foto=${lock.avatars?.length ?? 0} | hoy en tag_map=${avatarsWithTag(id).length}`);
    }

    const cards = [...document.querySelectorAll('.character_select')];
    L.push(`tarjetas .character_select: ${cards.length} | ocultas: ${cards.filter(c => c.classList.contains(HIDE)).length}`);
    if (cards[0]) L.push(`primera tarjeta: attrs=[${attrs(cards[0])}] avatarOf=${avatarOf(cards[0])}`);

    const first = [...blocked][0];
    if (first) {
        const idx = characters.findIndex(c => c.avatar === first);
        L.push(`ejemplo bloqueado: ${first} (índice ${idx})`);
        const el = document.querySelector(`.character_select[data-chid="${idx}"], .character_select[chid="${idx}"]`);
        L.push(el
            ? `su elemento: class="${el.className}" attrs=[${attrs(el)}] avatarOf=${avatarOf(el)} oculto=${el.classList.contains(HIDE)} display=${getComputedStyle(el).display}`
            : 'su elemento: NO encontrado en el DOM');
    }
    L.push(`#rm_print_characters_block: ${!!document.getElementById('rm_print_characters_block')} | #character_context_menu: ${!!document.getElementById('character_context_menu')}`);

    const box = $('<div><h3>Diagnóstico Tag Lock</h3><textarea class="text_pole" rows="12" readonly style="width:100%"></textarea></div>');
    box.find('textarea').val(L.join('\n'));
    await callGenericPopup(box, POPUP_TYPE.TEXT);
}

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
        <hr>
        <div id="tag_lock_diag" class="menu_button">Diagnóstico</div>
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
            avatars: avatarsWithTag(tagId),
        };
        save();
        scheduleExpiry();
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
        scheduleExpiry();
        renderPanel();
        applyHiding();
        toastr.success('Tag desbloqueado.', 'Tag Lock');
    });

    $(document).on('click', '.tag-lock-settings .inline-drawer-toggle', renderPanel);
    $(document).on('click', '#tag_lock_diag', showDiagnostics);

    renderPanel();
}

// ---------- Init ----------

jQuery(() => {
    setupPanel();
    applyHiding();

    const { eventSource, event_types } = ctx();
    const refresh = () => {
        applyHiding();
        guardCurrentChat();
    };
    [event_types.CHAT_CHANGED, event_types.CHARACTER_PAGE_LOADED, event_types.GROUP_UPDATED]
        .filter(Boolean)
        .forEach(ev => eventSource.on(ev, refresh));

    // Oculta al instante cualquier elemento nuevo (sin esperar, para que no parpadee)
    new MutationObserver((mutations) => {
        let blocked = null;
        for (const m of mutations) {
            for (const node of m.addedNodes) {
                if (node.nodeType !== 1) continue;
                const els = node.matches(SEL) ? [node] : [];
                els.push(...node.querySelectorAll(SEL));
                if (!els.length) continue;
                blocked ??= blockedAvatars();
                els.forEach(el => setHidden(el, isBlockedElement(el, blocked)));
            }
        }
    }).observe(document.body, { childList: true, subtree: true });

    if (event_types.CHARACTER_DUPLICATED) {
        eventSource.on(event_types.CHARACTER_DUPLICATED, (data) => {
            const { oldAvatar, newAvatar } = data ?? {};
            if (!oldAvatar || !newAvatar) return;
            const locks = getSettings().locks;
            let changed = false;
            for (const id of Object.keys(locks)) {
                const lock = locks[id];
                if (typeof lock !== 'object') continue;
                const had = lock.avatars?.includes(oldAvatar) || tag_map[oldAvatar]?.includes(id);
                if (had) {
                    lock.avatars ??= [];
                    if (!lock.avatars.includes(newAvatar)) lock.avatars.push(newAvatar);
                    changed = true;
                }
            }
            if (changed) {
                save();
                applyHiding();
            }
        });
    }

    scheduleExpiry();
});
