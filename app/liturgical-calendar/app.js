/**
 * appDEMO.js : Bridge JS pour liturgical-calendar-wasm (.kald v8 / .lits v2).
 *
 * Chargement : alloc_kald → copie → commit_kald, puis alloc_lits → copie →
 * commit_lits. Chaque commit valide intégralement le tampon et l'appariement
 * (compat_id du .lits == checksum du .kald) ; aucune lecture ne revalide.
 *
 * Pattern de lecture (2 appels) :
 *   kal_wasm_read_day(year, doy)         → TimelineEntry dans ENTRY_BUF
 *   kal_wasm_read_feast(primaryIndex)    → FeastEntry dans FEAST_BUF (O(1))
 *
 * Les flags (couleur, nature, précédence, statut) viennent de FeastEntry.flags.
 * Les bits d'occurrence (vesperae_i, vigilia) viennent de TimelineEntry.occurrence_flags.
 *
 * Routes :
 *   /YYYY         → vue annuelle (tableau 366 jours)
 *   /YYYY/MM/DD   → vue journalière (détail complet)
 *   /             → vue journalière, date du jour
 *
 * Compatibilité GitHub Pages : le path est restauré par index.html
 * (sessionStorage redirect depuis 404.html) avant l'exécution de ce module.
 *
 * Les données actives sont le couple d'un calendrier (.kald) et d'une langue (.lits).
 * Le choix de ces deux dimensions est indépendant.
 */

// Dossier du script (source de vérité pour les assets : CSS, JS, WASM).
// Utilisé pour construire WASM_URL et ARTIFACTS_ROOT, qui doivent toujours
// pointer vers l'endroit où les fichiers sont physiquement servis.
const SCRIPT_ROOT = new URL(".", import.meta.url).pathname;

// Racine des URLs de NAVIGATION (liens internes, picker).
// - Si l'URL courante est sous le préfixe du script (cas GH Pages), on garde
//   le préfixe pour rester cohérent.
// - Sinon (cas local où l'utilisateur navigue à /2027, /2027/01/03), on utilise
//   "/" pour des URLs propres.
const APP_ROOT = location.pathname.startsWith(SCRIPT_ROOT) ? SCRIPT_ROOT : "/";

const WASM_URL = `${SCRIPT_ROOT}liturgical_calendar_wasm.wasm`;

const ARTIFACTS_ROOT = `${SCRIPT_ROOT}artifacts/`;

// ── Catalogues statiques des datasets ────────────────────────────────────────

const CALENDARS = [
	{
		id: "generale",
		label: "Generale",
		kald: "romanus_generale.kald",
		lits: {
			la: "romanus_generale_la.lits",
			fr_FR: "romanus_generale_fr_FR.lits",
			en_EN: "romanus_generale_en_EN.lits",
		},
	},
	{
		id: "galliae",
		label: "Conferentiarum Galliae",
		kald: "romanus_conferentiarum_galliae.kald",
		lits: {
			la: "romanus_conferentiarum_galliae_la.lits",
			fr_FR: "romanus_conferentiarum_galliae_fr_FR.lits",
			en_EN: "romanus_conferentiarum_galliae_en_EN.lits",
		},
	},
	{
		id: "africae-septentrionalis",
		label: "Conferentiarum Africae Septentrionalis",
		kald: "romanus_conferentiarum_africae_septentrionalis.kald",
		lits: {
			la: "romanus_conferentiarum_africae_septentrionalis_la.lits",
			fr_FR: "romanus_conferentiarum_africae_septentrionalis_fr_FR.lits",
			en_EN: "romanus_conferentiarum_africae_septentrionalis_en_EN.lits",
		},
	},
	{
		id: "sancti-stephani",
		label: "Dioecesana Sancti-Stephani",
		kald: "romanus_dioecesana_sancti_stephani.kald",
		lits: {
			la: "romanus_dioecesana_sancti_stephani_la.lits",
			fr_FR: "romanus_dioecesana_sancti_stephani_fr_FR.lits",
			en_EN: "romanus_dioecesana_sancti_stephani_en_EN.lits",
		},
	},
];

const LITS_VARIANTS = [
	{ id: "la", label: "La", locale: "la" },
	{ id: "fr_FR", label: "Fr", locale: "fr-FR" },
	{ id: "en_EN", label: "En", locale: "en-GB" },
];

const DEFAULT_CALENDAR_ID = "generale";
const DEFAULT_LITS_ID = "la";
const STORAGE_CALENDAR_KEY = "liturgical_calendar_id";
const STORAGE_LITS_KEY = "liturgical_lits_id";

const KAL_ENGINE_OK = 0;
/** `kal_wasm_get_label*` : libellé trouvé / absent (≥ 0), erreur (< 0). */
const KAL_LABEL_FOUND = 1;

// Codes négatifs de l'ABI (Core + pont WASM), pour des messages lisibles.
const KAL_ERROR_NAMES = {
	"-1": "pointeur nul ou poignée fermée",
	"-2": ".kald trop court",
	"-3": "signature .kald absente",
	"-4": "version .kald non supportée",
	"-5": "SHA-256 du .kald incorrect",
	"-6": "taille ou offsets du .kald incohérents",
	"-7": "index hors plage",
	"-8": "lecture hors du Secondary Pool",
	"-9": "octet réservé du .kald non nul",
	"-10": "discriminant de layout incompatible",
	"-11": "champ rite du .kald mal formé",
	"-20": "état du pont non prêt",
	"-21": "tampon trop petit",
	"-22": ".lits non apparié à ce .kald (compat_id)",
	"-30": ".lits trop court",
	"-31": "signature .lits absente",
	"-32": "version .lits non supportée",
	"-33": "layout ou longueur du .lits incohérents",
	"-34": "SHA-256 du .lits incorrect",
	"-35": "table ou String Pool du .lits invalide",
};

function describeKalError(rc) {
	return `code ${rc}${KAL_ERROR_NAMES[rc] ? ` : ${KAL_ERROR_NAMES[rc]}` : ""}`;
}

const engine = {
	exports: null,
	memory: null,
	calendarId: DEFAULT_CALENDAR_ID,
	litsId: DEFAULT_LITS_ID,
	locale: "la",
	datasetReady: false,
	// Couverture du .kald actif, lue dans son en-tête.
	yearFrom: 0,
	yearTo: 0,
};

// Un seul verrou protège les deux sélecteurs : aucune transition concurrente.
let isSwitchingDataset = false;

// ── Lookup tables (miroir de types.rs) ───────────────────────────────────────

const PRECEDENCE = [
	"Triduum Sacrum",
	"Sollemnitates Maiores",
	"Sollemnitates Generales",
	"Sollemnitates Propria",
	"Festa Domini",
	"Dominicae per Annum",
	"Festa BMV et Sanctorum Generales",
	"Festa Propria",
	"Feriae Privilegiatae",
	"Memoriae Obligatoriae Generales",
	"Memoriae Obligatoriae Propria",
	"Memoriae ad Libitum",
	"Feriae per Annum",
];
const COLOR = ["Albus", "Rubeus", "Viridis", "Violaceus", "Rosaceus", "Niger"];
const COLOR_CSS = [
	"albus",
	"rubeus",
	"viridis",
	"violaceus",
	"rosaceus",
	"niger",
];
const NATURE = [
	"Sollemnitas",
	"Festum",
	"Dominica",
	"Memoria",
	"Commemoratio",
	"Feria",
];
const DISPOSITION = ["Celebranda", "Alternativa", "Commemorabilis", "Omissa"];
const PERIOD = [
	"Tempus Ordinarium",
	"Tempus Adventus",
	"Tempus Nativitatis",
	"Tempus Quadragesimae",
	"Triduum Paschale",
	"Tempus Paschale",
	"Dies Sancti",
];

// ── Layout 366 slots/an (Forge) ───────────────────────────────────────────────

const MONTH_OFFSETS = [0, 31, 60, 91, 121, 152, 182, 213, 244, 274, 305, 335];

function dateToDoy(_year, month, day) {
	return MONTH_OFFSETS[month - 1] + (day - 1);
}

function doyToMonthDay(doy) {
	for (let m = 11; m >= 0; m--) {
		if (doy >= MONTH_OFFSETS[m])
			return { month: m + 1, day: doy - MONTH_OFFSETS[m] + 1 };
	}
	return { month: 1, day: 1 };
}

function isLeapYear(year) {
	return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

/**
 * DOY du jour civil adjacent (`step` = ±1), borné à l'année affichée.
 * En année commune, le slot 59 est un padding sans date civile : il est sauté.
 */
function adjacentCivilDoy(year, doy, step) {
	const next = Math.min(365, Math.max(0, doy + step));
	return next === 59 && !isLeapYear(year) ? next + step : next;
}

function zeroPad(n) {
	return String(n).padStart(2, "0");
}

function formatDateLong(year, month, day) {
	return new Date(year, month - 1, day).toLocaleDateString(engine.locale, {
		weekday: "long",
		year: "numeric",
		month: "long",
		day: "numeric",
	});
}

// ── Sélection et chargement des datasets ─────────────────────────────────────

function getCalendar(calendarId) {
	return (
		CALENDARS.find((calendar) => calendar.id === calendarId) ?? CALENDARS[0]
	);
}

function getLitsVariant(litsId) {
	return (
		LITS_VARIANTS.find((variant) => variant.id === litsId) ?? LITS_VARIANTS[0]
	);
}

function readPreference(key) {
	try {
		return localStorage.getItem(key);
	} catch (err) {
		console.warn(`Lecture localStorage impossible (${key})`, err);
		return null;
	}
}

function savePreference(key, value) {
	try {
		localStorage.setItem(key, value);
	} catch (err) {
		// La persistance est facultative : elle ne doit pas invalider un dataset chargé.
		console.warn(`Écriture localStorage impossible (${key})`, err);
	}
}

function resolveCalendarId() {
	const saved = readPreference(STORAGE_CALENDAR_KEY);
	return CALENDARS.some((calendar) => calendar.id === saved)
		? saved
		: DEFAULT_CALENDAR_ID;
}

function resolveLitsId() {
	const saved = readPreference(STORAGE_LITS_KEY);
	return LITS_VARIANTS.some((variant) => variant.id === saved)
		? saved
		: DEFAULT_LITS_ID;
}

function getKaldUrl(calendarId) {
	return `${ARTIFACTS_ROOT}${getCalendar(calendarId).kald}`;
}

function getLitsUrl(calendarId, litsId) {
	const calendar = getCalendar(calendarId);
	const file = calendar.lits[litsId];

	if (!file) {
		throw new Error(
			`Aucun fichier .lits déclaré pour ${calendar.id}/${litsId}`,
		);
	}

	return `${ARTIFACTS_ROOT}${file}`;
}

async function fetchArrayBuffer(url) {
	const resp = await fetch(url);
	if (!resp.ok) throw new Error(`HTTP ${resp.status} sur ${url}`);
	return resp.arrayBuffer();
}

function commitKaldBuffer(kaldBuf) {
	const { exports, memory } = engine;

	const kaldPtr = exports.kal_wasm_alloc_kald(kaldBuf.byteLength);
	if (kaldPtr === 0) throw new Error("kald capacity error");

	copyToWasm(memory, kaldPtr, kaldBuf);

	const rc = exports.kal_wasm_commit_kald();
	if (rc !== KAL_ENGINE_OK)
		throw new Error(`kald commit failed (${describeKalError(rc)})`);

	// En-tête .kald validé : `epoch` (octet 8) et `range` (octet 10), u16 LE.
	const header = new DataView(kaldBuf, 0, 12);
	engine.yearFrom = header.getUint16(8, true);
	engine.yearTo = engine.yearFrom + header.getUint16(10, true) - 1;
}

function commitLitsBuffer(litsBuf) {
	const { exports, memory } = engine;

	const litsPtr = exports.kal_wasm_alloc_lits(litsBuf.byteLength);
	if (litsPtr === 0) throw new Error("lits capacity error");

	copyToWasm(memory, litsPtr, litsBuf);

	const rc = exports.kal_wasm_commit_lits();
	if (rc !== KAL_ENGINE_OK)
		throw new Error(`lits commit failed (${describeKalError(rc)})`);
}

function setActiveSelection(calendarId, litsId) {
	const variant = getLitsVariant(litsId);

	engine.calendarId = getCalendar(calendarId).id;
	engine.litsId = variant.id;
	engine.locale = variant.locale;
	engine.datasetReady = true;

	savePreference(STORAGE_CALENDAR_KEY, engine.calendarId);
	savePreference(STORAGE_LITS_KEY, engine.litsId);

	syncSwitchers();
}

// Une erreur de validation intervient après écriture dans les buffers statiques WASM.
// En cas d'échec d'une transition, on recharge donc le dernier couple actif depuis
// ses fichiers avant de rendre la main à l'interface.
async function restoreActiveDataset() {
	const calendarId = engine.calendarId;
	const litsId = engine.litsId;

	const [kaldBuf, litsBuf] = await Promise.all([
		fetchArrayBuffer(getKaldUrl(calendarId)),
		fetchArrayBuffer(getLitsUrl(calendarId, litsId)),
	]);

	commitKaldBuffer(kaldBuf);
	commitLitsBuffer(litsBuf);
}

async function restoreActiveLits() {
	const litsBuf = await fetchArrayBuffer(
		getLitsUrl(engine.calendarId, engine.litsId),
	);
	commitLitsBuffer(litsBuf);
}

async function applyLits(litsId) {
	const variant = getLitsVariant(litsId);
	const litsBuf = await fetchArrayBuffer(
		getLitsUrl(engine.calendarId, variant.id),
	);

	try {
		commitLitsBuffer(litsBuf);
	} catch (err) {
		if (engine.datasetReady) {
			try {
				await restoreActiveLits();
			} catch (restoreErr) {
				engine.datasetReady = false;
				syncSwitchers();

				throw new Error(
					`${err.message} ; restauration du fichier .lits actif impossible : ${restoreErr.message}. Rechargez la page.`,
				);
			}
		}

		throw err;
	}

	setActiveSelection(engine.calendarId, variant.id);
}

async function applyCalendar(calendarId) {
	const calendar = getCalendar(calendarId);
	const litsId = engine.litsId;

	// Les deux fichiers sont téléchargés et vérifiés avant toute écriture dans WASM.
	const [kaldBuf, litsBuf] = await Promise.all([
		fetchArrayBuffer(getKaldUrl(calendar.id)),
		fetchArrayBuffer(getLitsUrl(calendar.id, litsId)),
	]);

	try {
		commitKaldBuffer(kaldBuf);
		commitLitsBuffer(litsBuf);
	} catch (err) {
		if (engine.datasetReady) {
			try {
				await restoreActiveDataset();
			} catch (restoreErr) {
				engine.datasetReady = false;
				syncSwitchers();

				throw new Error(
					`${err.message} ; restauration du dataset actif impossible : ${restoreErr.message}. Rechargez la page.`,
				);
			}
		}

		throw err;
	}

	setActiveSelection(calendar.id, litsId);
}

function syncLanguageButtons(activeId = engine.litsId) {
	const container = document.getElementById("lang-switcher");
	if (!container) return;

	for (const btn of container.querySelectorAll("button[data-lits-id]")) {
		const isActive = btn.dataset.litsId === activeId;

		btn.setAttribute("aria-pressed", String(isActive));
		btn.classList.toggle("is-active", isActive);
		btn.disabled = isSwitchingDataset || !engine.datasetReady;
	}
}

function syncCalendarSelect() {
	const select = document.getElementById("calendar-select");
	if (!select) return;

	select.value = engine.calendarId;
	select.disabled = isSwitchingDataset || !engine.datasetReady;
}

function syncSwitchers() {
	syncLanguageButtons();
	syncCalendarSelect();
}

function showSwitchError(kind, id, err) {
	const status = document.getElementById("status");

	if (status) {
		status.textContent = `Erreur changement ${kind} (${id}) : ${err.message}`;
		status.hidden = false;
	}

	console.error(err);
}

function clearStatus() {
	const status = document.getElementById("status");
	if (status) status.hidden = true;
}

function initLanguageSwitcher() {
	const container = document.getElementById("lang-switcher");
	if (!container) return;

	container.innerHTML = LITS_VARIANTS.map(
		(variant) =>
			`<button type="button" class="button" data-lits-id="${variant.id}" aria-pressed="false">${variant.label}</button>`,
	).join("");

	syncLanguageButtons();

	container.addEventListener("click", async (event) => {
		const btn =
			event.target instanceof Element
				? event.target.closest("button[data-lits-id]")
				: null;

		if (!btn || isSwitchingDataset || !engine.datasetReady) return;

		const nextId = btn.dataset.litsId;
		if (nextId === engine.litsId) return;

		isSwitchingDataset = true;
		syncSwitchers();

		try {
			await applyLits(nextId);
			renderCurrentRoute();
			clearStatus();
		} catch (err) {
			showSwitchError("langue", nextId, err);
		} finally {
			isSwitchingDataset = false;
			syncSwitchers();
		}
	});
}

function initCalendarSwitcher() {
	const container = document.getElementById("calendar-switcher");
	if (!container) return;

	const options = CALENDARS.map(
		(calendar) => `<option value="${calendar.id}">${calendar.label}</option>`,
	).join("");
	container.innerHTML = `<div class="input"><label for="calendar-select" class="sr-only">Calendrier</label><select id="calendar-select">${options}</select></div>`;

	const select = document.getElementById("calendar-select");
	syncCalendarSelect();

	select.addEventListener("change", async () => {
		const nextId = select.value;

		if (
			isSwitchingDataset ||
			!engine.datasetReady ||
			nextId === engine.calendarId
		) {
			syncCalendarSelect();
			return;
		}

		isSwitchingDataset = true;
		syncSwitchers();

		try {
			await applyCalendar(nextId);
			renderCurrentRoute();
			clearStatus();
		} catch (err) {
			showSwitchError("calendrier", nextId, err);
		} finally {
			isSwitchingDataset = false;
			syncSwitchers();
		}
	});
}

// ── Routage Dynamique (Consommation du jeton SPA) ────────────────────────────

function isValidDate(year, month, day) {
	const d = new Date(year, month - 1, day);
	return (
		d.getFullYear() === year &&
		d.getMonth() === month - 1 &&
		d.getDate() === day
	);
}

function detectRoute() {
	let raw = sessionStorage.getItem("spa_redirect") || window.location.pathname;

	if (APP_ROOT.endsWith("/") && raw === APP_ROOT.slice(0, -1)) {
		raw = "";
	} else if (raw.startsWith(APP_ROOT)) {
		raw = raw.slice(APP_ROOT.length);
	}

	// Retire les slashs en tête ET en queue : gère le cas GH Pages
	// (préfixe retiré par APP_ROOT ci-dessus) et le cas local où
	// l'URL ne porte pas le préfixe (raw = "/2027/01/03").
	raw = raw.replace(/^\/+/, "").replace(/\/+$/, "");

	if (raw === "") {
		const now = new Date();
		return {
			type: "day",
			year: now.getFullYear(),
			month: now.getMonth() + 1,
			day: now.getDate(),
		};
	}

	const mYear = raw.match(/^(\d{4})$/);
	if (mYear) {
		const year = parseInt(mYear[1], 10);
		if (year < engine.yearFrom || year > engine.yearTo) {
			return { type: "not-found" };
		}
		return { type: "year", year };
	}

	const mDay = raw.match(/^(\d{4})\/(\d{2})\/(\d{2})$/);
	if (mDay) {
		const year = parseInt(mDay[1], 10);
		const month = parseInt(mDay[2], 10);
		const day = parseInt(mDay[3], 10);

		if (!isValidDate(year, month, day)) return { type: "not-found" };

		return { type: "day", year, month, day };
	}

	return { type: "not-found" };
}

/**
 * Année à afficher dans le picker pour une route donnée.
 * Année / jour : l'année de la route.
 * 404 : année courante (permet de rebondir vers une année valide).
 */
function getYearForPicker(route) {
	if (route.type === "year" || route.type === "day") return route.year;
	return new Date().getFullYear();
}

/**
 * Monte (ou remonte) le picker d'année dans son slot global.
 * Appelé à chaque changement de route, indépendamment de la vue affichée.
 */
function syncYearPicker(route) {
	const slot = document.getElementById("year-picker-slot");
	if (!slot) return;
	mountYearPicker(slot, getYearForPicker(route));
}

function renderCurrentRoute() {
	const { exports, memory } = engine;
	const route = detectRoute();

	// Le picker est un composant global : il est synchronisé avant le rendu
	// de la vue, quelle que soit la route.
	syncYearPicker(route);

	if (route.type === "not-found") {
		renderNotFound();
	} else if (route.type === "year") {
		renderYear(route.year, exports, memory);
	} else {
		renderDay(route.year, route.month, route.day, exports, memory);
	}
}

// ── Utilitaires WASM ──────────────────────────────────────────────────────────

function copyToWasm(memory, ptr, buffer) {
	new Uint8Array(memory.buffer, ptr, buffer.byteLength).set(
		new Uint8Array(buffer),
	);
}

const decoder = new TextDecoder("utf-8");

function wasmStr(memory, ptr, len) {
	return decoder.decode(new Uint8Array(memory.buffer, ptr, len));
}

function decodeFeastFlags(flags) {
	return {
		precedence: flags & 0x000f,
		color: (flags >> 4) & 0x000f,
		disposition: (flags >> 8) & 0x0003,
		nature: (flags >> 11) & 0x0007,
		hasVigil: !!(flags & (1 << 14)),
	};
}

function decodeOccurrenceFlags(occFlags) {
	return {
		hasVesperaeI: !!(occFlags & 0b01),
		hasVigilia: !!(occFlags & 0b10),
	};
}

function renderMarkdown(text) {
	return text.replace(/\*([^*]+)\*/g, "<em>$1</em>");
}

// Absence (0) et erreur (< 0) sont distinctes : une absence donne `null`, une
// erreur lève — après validation au chargement, elle trahit un défaut.
function resolveById(exports, memory, feastId, year) {
	const rc = exports.kal_wasm_get_label_by_id(feastId, year);
	if (rc < 0) {
		throw new Error(
			`lecture du libellé ${feastId}/${year} impossible (${describeKalError(rc)})`,
		);
	}
	if (rc !== KAL_LABEL_FOUND) return null;

	const label = wasmStr(
		memory,
		exports.kal_wasm_label_ptr(),
		exports.kal_wasm_label_len(),
	);
	const annLen = exports.kal_wasm_annotation_len();
	const annotation =
		annLen > 0
			? wasmStr(memory, exports.kal_wasm_annotation_ptr(), annLen)
			: null;

	return { label, annotation };
}

// ── Lecture des données (WASM → objets JS) ───────────────────────────────────

/**
 * Lit un feast par son index dans le registre (primaire ou secondaire).
 * Retourne `null` si `kal_wasm_read_feast` échoue.
 *
 * @param {object}  exports
 * @param {WebAssembly.Memory} memory
 * @param {number}  registryIndex - index dans le Feast registry
 * @param {number}  year
 * @returns {object|null} `{ feastId, label, annotation, precedence, color,
 *                           disposition, nature, hasVigil }`
 */
function readFeast(exports, memory, registryIndex, year) {
	if (exports.kal_wasm_read_feast(registryIndex) !== KAL_ENGINE_OK) return null;

	const fv = new DataView(memory.buffer, exports.kal_wasm_feast_ptr(), 4);
	const feastId = fv.getUint16(0, true);
	const feastFlags = fv.getUint16(2, true);

	const res = resolveById(exports, memory, feastId, year);
	const flags = decodeFeastFlags(feastFlags);

	return {
		feastId,
		...flags,
		label:
			res?.label ?? `Fête inconnue (0x${feastId.toString(16).toUpperCase()})`,
		annotation: res?.annotation ?? null,
	};
}

/**
 * Collecte les feasts secondaires d'une entrée de timeline.
 *
 * @returns {object[]} tableau de feasts (éventuellement vide)
 */
function collectSecondaryFeasts(exports, memory, secOffset, secCount, year) {
	if (secCount === 0) return [];
	if (exports.kal_wasm_read_secondary(secOffset, secCount) !== KAL_ENGINE_OK)
		return [];

	const sv = new DataView(
		memory.buffer,
		exports.kal_wasm_secondary_ptr(),
		secCount * 2,
	);
	const feasts = [];

	for (let i = 0; i < secCount; i++) {
		const ridx = sv.getUint16(i * 2, true);
		if (ridx === 0) continue;

		const feast = readFeast(exports, memory, ridx, year);
		if (feast) feasts.push(feast);
	}

	return feasts;
}

// ── Composants de rendu (HTML découplé des données) ──────────────────────────

/**
 * Tableau de détail pour un feast (primaire ou secondaire).
 *
 * @param {object} feast   - objet issu de `readFeast`
 * @param {object} [opts]
 * @param {string} [opts.dispositionLabel="Statut"] - libellé de la ligne disposition
 * @param {boolean} [opts.showOccurrence=false]      - ajoute les lignes Vêpres I / Vigile
 * @param {boolean} [opts.showPeriod=false]          - ajoute la ligne Period
 * @returns {string} HTML
 */
function renderFeastDetailTable(
	feast,
	{
		dispositionLabel = "Statut",
		showOccurrence = false,
		showPeriod = false,
	} = {},
) {
	const colorCss = COLOR_CSS[feast.color] ?? "";
	const caption = feast.annotation
		? `${feast.label}. ${renderMarkdown(feast.annotation)}`
		: feast.label;

	let rows = "";
	rows += `<tr><td>Feast ID</td><td>0x${feast.feastId.toString(16).toUpperCase().padStart(4, "0")}</td></tr>`;
	rows += `<tr><td>Precedence</td><td>${PRECEDENCE[feast.precedence] ?? feast.precedence} (${feast.precedence + 1})</td></tr>`;
	rows += `<tr><td>${dispositionLabel}</td><td>${DISPOSITION[feast.disposition]}</td></tr>`;
	rows += `<tr><td>Nature</td><td>${NATURE[feast.nature] ?? feast.nature}</td></tr>`;
	rows += `<tr><td>Color</td><td>${COLOR[feast.color] ?? feast.color}</td></tr>`;

	if (showOccurrence) {
		if (feast.hasVigil)
			rows += `<tr><td>Vigile propre</td><td>oui (invariant)</td></tr>`;
		if (feast.hasVesperaeI)
			rows += `<tr><td>Vêpres I</td><td>ce soir</td></tr>`;
		if (feast.hasVigilia) rows += `<tr><td>Vigile</td><td>ce soir</td></tr>`;
	}

	if (showPeriod) {
		rows += `<tr><td>Period</td><td>${PERIOD[feast.period] ?? feast.period}</td></tr>`;
	}

	return `<table class="table liturgical-calendar">
		<caption class="h4 color-${colorCss}">${caption}</caption>
		<tbody>${rows}</tbody>
	</table>`;
}

/**
 * Navigation jour précédent / vue annuelle / jour suivant.
 * @returns {string} HTML
 */
function buildDayNav(year, month, day) {
	const doy = dateToDoy(year, month, day);
	const prev = doyToMonthDay(adjacentCivilDoy(year, doy, -1));
	const next = doyToMonthDay(adjacentCivilDoy(year, doy, 1));
	const prevHref = `${APP_ROOT}${year}/${zeroPad(prev.month)}/${zeroPad(prev.day)}`;
	const nextHref = `${APP_ROOT}${year}/${zeroPad(next.month)}/${zeroPad(next.day)}`;

	return `<nav class="liturgical-calendar-navigation flex gap gap-bottom text-center">
		<a class="button" href="${prevHref}">Jour précédent</a>
		<a class="button" href="${APP_ROOT}${year}">Vue annuelle</a>
		<a class="button" href="${nextHref}">Jour suivant</a>
	</nav>`;
}

/**
 * Message "pas de célébration" (jour vide).
 * @returns {string} HTML
 */
function renderEmptyDay() {
	return '<div class="message-highlight"><svg class="icon" role="img" focusable="false"><use href="/sprites/util.svg#pencil"></use></svg><div><p>Pas de célébration répertoriée pour cette date.</p></div></div>';
}

const YEAR_MIN = 1969;
const YEAR_MAX = 2399;

function clampYear(value) {
	if (!Number.isInteger(value)) return null;
	if (value < YEAR_MIN) return YEAR_MIN;
	if (value > YEAR_MAX) return YEAR_MAX;
	return value;
}

/**
 * Monte le sélecteur d'année dans `container` et attache ses événements.
 * Le conteneur est supposé déjà contextuellement dans un `<nav>` (barre de
 * contrôles) : on n'émet pas de nav imbriqué.
 */
function mountYearPicker(container, year) {
	container.innerHTML = `<div class="input">
		<label class="sr-only" for="year-picker">Année</label>
		<input id="year-picker" type="number" min="${YEAR_MIN}" max="${YEAR_MAX}" step="1" value="${year}" inputmode="numeric" />
	</div>`;

	const input = container.querySelector("#year-picker");
	const navigate = () => {
		const next = clampYear(input.valueAsNumber);
		if (next === null || next === year) return;
		window.location.assign(`${APP_ROOT}${next}`);
	};

	input.addEventListener("change", navigate);
	input.addEventListener("keydown", (event) => {
		if (event.key === "Enter") {
			event.preventDefault();
			navigate();
		}
	});
}

/**
 * Structure du tableau annuel.
 * @returns {string} HTML
 */
function buildYearTable(rowsHtml) {
	return `<table class="table liturgical-calendar">
		<thead>
			<tr>
				<th>Doy</th>
				<th>Date</th>
				<th>Celebrationes</th>
			</tr>
		</thead>
		<tbody class="table">${rowsHtml}</tbody>
	</table>`;
}

/**
 * Une ligne du tableau annuel.
 * @returns {string} HTML
 */
function renderYearRow({ year, doy, month, day, colorCss, featsHtml }) {
	const href = `${APP_ROOT}${year}/${zeroPad(month)}/${zeroPad(day)}`;
	return `<tr>
		<td class="doy"><a id="doy-${doy}" href="#doy-${doy}">${doy}</a></td>
		<td class="date"><a href="${href}">${zeroPad(day)}/${zeroPad(month)}</a></td>
		<td class="feasts">${featsHtml}</td>
	</tr>`;
}

// ── Vues (orchestration : lisent les données, montent les composants) ────────

function renderYear(year, exports, memory) {
	document.title = `Calendarium ${year}`;

	// Le titre de l'interface reste indépendant du calendrier sélectionné.
	document.getElementById("h1").innerHTML =
		`Calendarium Romanum Generale <span>. pro ${year}</span>`;

	// Visibilité des vues
	document.getElementById("day-view").hidden = true;
	document.getElementById("error-view").hidden = true;
	document.getElementById("year-view").hidden = false;

	const yearTableEl = document.getElementById("year-table");

	const entryPtr = exports.kal_wasm_entry_ptr();
	const feastPtr = exports.kal_wasm_feast_ptr();

	let rowsHtml = "";

	for (let doy = 0; doy < 366; doy++) {
		if (exports.kal_wasm_read_day(year, doy) !== KAL_ENGINE_OK) continue;

		const ev = new DataView(memory.buffer, entryPtr, 8);
		const primaryIndex = ev.getUint16(0, true);
		const secOffset = ev.getUint16(2, true);
		const secCount = ev.getUint8(5);

		if (primaryIndex === 0) continue;

		// Couleur du feast primaire (lecture directe pour éviter un resolveById inutile)
		let colorCss = "";
		if (exports.kal_wasm_read_feast(primaryIndex) === KAL_ENGINE_OK) {
			const fv = new DataView(memory.buffer, feastPtr, 4);
			const color = (fv.getUint16(2, true) >> 4) & 0x000f;
			colorCss = COLOR_CSS[color] ?? "";
		}

		const { month, day } = doyToMonthDay(doy);
		let featsHtml = "";

		const labelRc = exports.kal_wasm_get_label(year, doy);
		if (labelRc < 0) {
			throw new Error(
				`lecture du libellé ${year}/${doy} impossible (${describeKalError(labelRc)})`,
			);
		}

		if (labelRc === KAL_LABEL_FOUND) {
			const label = wasmStr(
				memory,
				exports.kal_wasm_label_ptr(),
				exports.kal_wasm_label_len(),
			);
			featsHtml += `<p class="color-${colorCss}">${label}</p>`;
		}

		const secondaries = collectSecondaryFeasts(
			exports,
			memory,
			secOffset,
			secCount,
			year,
		);
		for (const sec of secondaries) {
			const secColor = COLOR_CSS[sec.color] ?? "";
			featsHtml += `<p class="secondary color-${secColor}">${sec.label}</p>`;
		}

		rowsHtml += renderYearRow({
			year,
			doy,
			month,
			day,
			colorCss,
			featsHtml,
		});
	}

	// Le picker d'année n'est plus monté ici : il vit dans #year-picker-slot
	// via syncYearPicker(), appelé par renderCurrentRoute().
	yearTableEl.innerHTML = buildYearTable(rowsHtml);
}

function renderDay(year, month, day, exports, memory) {
	// Visibilité des vues
	document.getElementById("year-view").hidden = true;
	document.getElementById("error-view").hidden = true;
	document.getElementById("day-view").hidden = false;

	const doy = dateToDoy(year, month, day);
	document.title = `${zeroPad(day)}/${zeroPad(month)}/${year}`;

	// Le titre de l'interface reste indépendant du calendrier sélectionné.
	document.getElementById("h1").innerHTML =
		`Calendarium Romanum Generale <span>. ${formatDateLong(year, month, day)}</span>`;

	const navEl = document.getElementById("day-nav");
	const primaryEl = document.getElementById("day-primary");
	const secondaryEl = document.getElementById("day-secondary");

	navEl.innerHTML = buildDayNav(year, month, day);

	if (exports.kal_wasm_read_day(year, doy) !== KAL_ENGINE_OK) {
		primaryEl.textContent = "Erreur lecture entrée";
		secondaryEl.innerHTML = "";
		return;
	}

	const ev = new DataView(memory.buffer, exports.kal_wasm_entry_ptr(), 8);
	const primaryIndex = ev.getUint16(0, true);
	const secOffset = ev.getUint16(2, true);
	const occFlags = ev.getUint8(4);
	const secCount = ev.getUint8(5);

	const { hasVesperaeI, hasVigilia } = decodeOccurrenceFlags(occFlags);

	if (primaryIndex === 0) {
		primaryEl.innerHTML = renderEmptyDay();
		secondaryEl.innerHTML = "";
		return;
	}

	const feastData = readFeast(exports, memory, primaryIndex, year);
	const primary = feastData
		? {
				...feastData,
				hasVesperaeI,
				hasVigilia,
				period: exports.kal_wasm_entry_liturgical_period(),
			}
		: null;

	if (primary) {
		primaryEl.innerHTML = `<div class="grid3 gap gap-top gap-bottom">${renderFeastDetailTable(primary, { showOccurrence: true, showPeriod: true })}</div>`;
	} else {
		primaryEl.innerHTML = renderEmptyDay();
	}

	const secondaries = collectSecondaryFeasts(
		exports,
		memory,
		secOffset,
		secCount,
		year,
	);

	if (secondaries.length > 0) {
		const cards = secondaries
			.map(
				(sec) =>
					`<div>${renderFeastDetailTable(sec, { dispositionLabel: "Disposition" })}</div>`,
			)
			.join("");
		secondaryEl.innerHTML = `<h2 class="h3">Célébrations secondaires ou omises</h2>
			<div class="grid3 gap">${cards}</div>`;
	} else {
		secondaryEl.innerHTML = "";
	}
}

function renderNotFound() {
	document.title = "Calendarium — 404";

	document.getElementById("h1").innerHTML = "Calendarium Romanum Generale";

	document.getElementById("year-view").hidden = true;
	document.getElementById("day-view").hidden = true;
	document.getElementById("error-view").hidden = false;

	document.getElementById("error-view").innerHTML = `
		<div class="message-highlight">
			<p>Page introuvable.</p>
			<p><a class="button" href="${APP_ROOT}">Retour au calendrier</a></p>
		</div>`;
}

// ── Initialisation ───────────────────────────────────────────────────────────

async function init() {
	const status = document.getElementById("status");

	try {
		const initialCalendarId = resolveCalendarId();
		const initialLitsId = resolveLitsId();

		const [wasmResp, kaldBuf, litsBuf] = await Promise.all([
			fetch(WASM_URL),
			fetchArrayBuffer(getKaldUrl(initialCalendarId)),
			fetchArrayBuffer(getLitsUrl(initialCalendarId, initialLitsId)),
		]);

		if (!wasmResp.ok)
			throw new Error(`HTTP ${wasmResp.status} sur ${WASM_URL}`);

		const wasmBytes = await wasmResp.arrayBuffer();
		const { instance } = await WebAssembly.instantiate(wasmBytes, {});
		const exports = instance.exports;

		engine.exports = exports;
		engine.memory = exports.memory;

		commitKaldBuffer(kaldBuf);
		commitLitsBuffer(litsBuf);

		setActiveSelection(initialCalendarId, initialLitsId);

		initLanguageSwitcher();
		initCalendarSwitcher();

		if (status) status.hidden = true;

		renderCurrentRoute();

		const virtualRoute = sessionStorage.getItem("spa_redirect");

		if (virtualRoute) {
			sessionStorage.removeItem("spa_redirect");

			if (virtualRoute !== window.location.pathname) {
				window.history.replaceState(null, "", virtualRoute);
			}
		}
	} catch (err) {
		if (status) {
			status.textContent = `Erreur : ${err.message}`;
			status.hidden = false;
		}

		console.error(err);
	}
}

init();
