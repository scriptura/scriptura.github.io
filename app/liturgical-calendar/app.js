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

const APP_ROOT = new URL(".", import.meta.url).pathname;

const WASM_URL = `${APP_ROOT}liturgical_calendar_wasm.wasm`;

const ARTIFACTS_ROOT = `${APP_ROOT}artifacts/`;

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

	raw = raw.replace(/\/$/, "");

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

function renderCurrentRoute() {
	const { exports, memory } = engine;
	const route = detectRoute();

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

function resolveSecondary(exports, memory, registryIndex, year) {
	if (exports.kal_wasm_read_feast(registryIndex) !== KAL_ENGINE_OK) return null;

	const fv = new DataView(memory.buffer, exports.kal_wasm_feast_ptr(), 4);
	const feastId = fv.getUint16(0, true);
	const feastFlags = fv.getUint16(2, true);

	const res = resolveById(exports, memory, feastId, year);
	if (!res) return null;

	return { ...res, feastId, feastFlags };
}

// ── Vue annuelle ──────────────────────────────────────────────────────────────

function renderYear(year, exports, memory) {
	document.title = `Calendarium ${year}`;

	// Le titre de l'interface reste indépendant du calendrier sélectionné.
	document.getElementById("h1").innerHTML =
		`Calendarium Romanum Generale <span>. pro ${year}</span>`;

	const yearContent = document.getElementById("year-content");
	document.getElementById("day-content").hidden = true;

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

		let colorCss = "";

		if (exports.kal_wasm_read_feast(primaryIndex) === KAL_ENGINE_OK) {
			const fv = new DataView(memory.buffer, feastPtr, 4);
			const color = (fv.getUint16(2, true) >> 4) & 0x000f;
			colorCss = COLOR_CSS[color] ?? "";
		}

		const { month, day } = doyToMonthDay(doy);
		const href = `${APP_ROOT}${year}/${zeroPad(month)}/${zeroPad(day)}`;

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

		if (
			secCount > 0 &&
			exports.kal_wasm_read_secondary(secOffset, secCount) === KAL_ENGINE_OK
		) {
			const sv = new DataView(
				memory.buffer,
				exports.kal_wasm_secondary_ptr(),
				secCount * 2,
			);

			for (let i = 0; i < secCount; i++) {
				const ridx = sv.getUint16(i * 2, true);
				if (ridx === 0) continue;

				const res = resolveSecondary(exports, memory, ridx, year);
				if (!res) continue;

				const secColor =
					COLOR_CSS[decodeFeastFlags(res.feastFlags).color] ?? "";
				featsHtml += `<p class="secondary color-${secColor}">${res.label}</p>`;
			}
		}

		rowsHtml += `<tr>
            <td class="doy"><a id="doy-${doy}" href="#doy-${doy}">${doy}</a></td>
            <td class="date"><a href="${href}">${zeroPad(day)}/${zeroPad(month)}</a></td>
            <td class="feasts">${featsHtml}</td>
        </tr>`;
	}

	const MIN_YEAR = 1969;
	const MAX_YEAR = 2399;

	const clampYear = (value) => {
		if (!Number.isInteger(value)) return null;
		return value < MIN_YEAR ? MIN_YEAR : value > MAX_YEAR ? MAX_YEAR : value;
	};

	yearContent.innerHTML = `
	<nav class="liturgical-calendar-navigation flex gap gap-bottom text-center">
		<div class="input">
		<label class="sr-only" for="year-picker">Année</label>
		<input
			id="year-picker"
			type="number"
			min="${MIN_YEAR}"
			max="${MAX_YEAR}"
			step="1"
			value="${year}"
			inputmode="numeric"
		/>
		</div>
	</nav>
	<div>
		<table class="table liturgical-calendar">
		<thead>
			<tr>
			<th>Doy</th>
			<th>Date</th>
			<th>Celebrationes</th>
			</tr>
		</thead>
		<tbody class="table">${rowsHtml}</tbody>
		</table>
	</div>`;

	const yearPicker = yearContent.querySelector("#year-picker");
	const navigateToYear = () => {
		const nextYear = clampYear(yearPicker.valueAsNumber);
		if (nextYear === null || nextYear === year) return;
		window.location.assign(`${APP_ROOT}${nextYear}`);
	};

	yearPicker.addEventListener("change", navigateToYear);
	yearPicker.addEventListener("keydown", (event) => {
		if (event.key === "Enter") {
			event.preventDefault();
			navigateToYear();
		}
	});

	yearContent.hidden = false;
}

// ── Vue journalière ─────────────────────────────────────────────────────────

function renderDay(year, month, day, exports, memory) {
	document.getElementById("year-content").hidden = true;

	const doy = dateToDoy(year, month, day);
	document.title = `${zeroPad(day)}/${zeroPad(month)}/${year}`;

	// Le titre de l'interface reste indépendant du calendrier sélectionné.
	document.getElementById("h1").innerHTML =
		`Calendarium Romanum Generale <span>. ${formatDateLong(year, month, day)}</span>`;

	const entryPtr = exports.kal_wasm_entry_ptr();
	const feastPtr = exports.kal_wasm_feast_ptr();
	const container = document.getElementById("day-content");

	if (exports.kal_wasm_read_day(year, doy) !== KAL_ENGINE_OK) {
		container.textContent = "Erreur lecture entrée";
		container.hidden = false;
		return;
	}

	const ev = new DataView(memory.buffer, entryPtr, 8);
	const primaryIndex = ev.getUint16(0, true);
	const secOffset = ev.getUint16(2, true);
	const occFlags = ev.getUint8(4);
	const secCount = ev.getUint8(5);

	const prev = doyToMonthDay(adjacentCivilDoy(year, doy, -1));
	const next = doyToMonthDay(adjacentCivilDoy(year, doy, 1));
	const prevHref = `${APP_ROOT}${year}/${zeroPad(prev.month)}/${zeroPad(prev.day)}`;
	const nextHref = `${APP_ROOT}${year}/${zeroPad(next.month)}/${zeroPad(next.day)}`;

	let html = "";

	html += `
      <nav class="liturgical-calendar-navigation flex gap gap-bottom text-center">
        <a class="button" href="${prevHref}">Jour précédent</a>
        <a class="button" href="${APP_ROOT}${year}">Vue annuelle</a>
        <a class="button" href="${nextHref}">Jour suivant</a>
      </nav>`;

	if (primaryIndex !== 0) {
		let feastFlags = 0,
			feastId = 0;

		if (exports.kal_wasm_read_feast(primaryIndex) === KAL_ENGINE_OK) {
			const fv = new DataView(memory.buffer, feastPtr, 4);
			feastId = fv.getUint16(0, true);
			feastFlags = fv.getUint16(2, true);
		}

		const { precedence, color, disposition, nature, hasVigil } =
			decodeFeastFlags(feastFlags);
		const period = exports.kal_wasm_entry_liturgical_period();
		const { hasVesperaeI, hasVigilia } = decodeOccurrenceFlags(occFlags);

		const res = resolveById(exports, memory, feastId, year);
		const label = res
			? res.label
			: `Fête inconnue (0x${feastId.toString(16).toUpperCase()})`;
		const annotation = res ? res.annotation : null;

		html += `<div class="grid3 gap gap-top gap-bottom">`;
		html += `<table class="table liturgical-calendar">`;
		html += `<caption class="h4 color-${COLOR_CSS[color] ?? ""}">`;
		html += `${label}`;

		if (annotation) html += `. ${renderMarkdown(annotation)}`;

		html += `</caption>`;
		html += `<tbody>`;
		html += `<tr><td>Feast ID</td><td>0x${feastId.toString(16).toUpperCase().padStart(4, "0")}</td></tr>
        <tr><td>Precedence</td><td>${PRECEDENCE[precedence] ?? precedence} (${precedence + 1})</td></tr>
        <tr><td>Statut</td><td>${DISPOSITION[disposition]}</td></tr>
        <tr><td>Nature</td><td>${NATURE[nature] ?? nature}</td></tr>
        <tr><td>Color</td><td>${COLOR[color] ?? color}</td></tr>`;

		if (hasVigil)
			html += `<tr><td>Vigile propre</td><td>oui (invariant)</td></tr>`;
		if (hasVesperaeI) html += `<tr><td>Vêpres I</td><td>ce soir</td></tr>`;
		if (hasVigilia) html += `<tr><td>Vigile</td><td>ce soir</td></tr>`;

		html += `<tr><td>Period</td><td>${PERIOD[period] ?? period}</td></tr>`;
		html += `</tbody>`;
		html += `</table>`;
		html += `</div>`;

		if (
			secCount > 0 &&
			exports.kal_wasm_read_secondary(secOffset, secCount) === KAL_ENGINE_OK
		) {
			const sv = new DataView(
				memory.buffer,
				exports.kal_wasm_secondary_ptr(),
				secCount * 2,
			);

			html += `<h2 class="h3">Célébrations secondaires ou omises</h2>`;
			html += `<div class="grid3 gap">`;

			for (let i = 0; i < secCount; i++) {
				const ridx = sv.getUint16(i * 2, true);
				if (ridx === 0) continue;

				const resSec = resolveSecondary(exports, memory, ridx, year);
				if (!resSec) continue;

				const sf = decodeFeastFlags(resSec.feastFlags);

				html += `<div>`;
				html += `<table class="table liturgical-calendar">`;
				html += `<caption class="h4 color-${COLOR_CSS[sf.color] ?? ""}">`;
				html += `${resSec.label}`;

				if (resSec.annotation) html += `. ${renderMarkdown(resSec.annotation)}`;

				html += `</caption>`;
				html += `<tbody>`;
				html += `<tr><td>Feast ID</td><td>0x${resSec.feastId.toString(16).toUpperCase().padStart(4, "0")}</td></tr>`;
				html += `<tr><td>Precedence</td><td>${PRECEDENCE[sf.precedence] ?? sf.precedence} (${sf.precedence + 1})</td></tr>`;
				html += `<tr><td>Nature</td><td>${NATURE[sf.nature] ?? sf.nature}</td></tr>`;
				html += `<tr><td>Color</td><td>${COLOR[sf.color] ?? sf.color}</td></tr>`;
				html += `<tr><td>Disposition</td><td>${DISPOSITION[sf.disposition]}</td></tr>`;
				html += `</tbody>`;
				html += `</table>`;
				html += `</div>`;
			}

			html += `</div>`;
		}
	} else {
		html +=
			'<div class="message-highlight"><svg class="icon" role="img" focusable="false"><use href="/sprites/util.svg#pencil"></use></svg><div><p>Pas de célébration répertoriée pour cette date.</p></div></div>';
	}

	container.innerHTML = html;
	container.hidden = false;
}

// ── Vue 404 ──────────────────────────────────────────────────────────────────

function renderNotFound() {
	document.title = "Calendarium — 404";

	document.getElementById("h1").innerHTML = "Calendarium Romanum Generale";

	const yearContent = document.getElementById("year-content");
	const dayContent = document.getElementById("day-content");

	yearContent.hidden = true;
	dayContent.hidden = false;
	dayContent.innerHTML = `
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
