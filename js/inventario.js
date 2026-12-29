import { usd, round2 } from './utils/format.js';
import { apiJson as api } from './utils/api.js';
import { conAutorizacion } from './autorizacion.js';

const API = '/api/inventario';
const $ = (sel, raiz = document) => raiz.querySelector(sel);
const $$ = (sel, raiz = document) => [...raiz.querySelectorAll(sel)];
function el(tag, props = {}, ...hijos) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) (k in n && k !== 'list' ? (n[k] = v) : n.setAttribute(k, v));
    n.append(...hijos);
    return n;
}

const TIPOS = {
    REGISTRO: ['Registro', 1], LLEGADA: ['Llegada', 1], SALIDA_VENTA: ['Venta', -1],
    SALIDA_OTRO: ['Salida por otro motivo', -1], AJUSTE_ENTRADA: ['Ajuste de entrada', 1],
    AJUSTE_SALIDA: ['Ajuste de salida', -1], DEVOLUCION_CLIENTE: ['Devolución de cliente', 1],
    DEVOLUCION_PROVEEDOR: ['Devolución a proveedor', -1],
};
const MOTIVOS = {
    salida: ['Daño', 'Vencimiento', 'Obsequio', 'Muestra', 'Pérdida', 'Uso interno', 'Otro'],
    ajuste: ['Conteo físico', 'Error de registro', 'Otro'],
};
// Campos de cada variante, agrupados para que el formulario sea más fácil de recorrer.
// [clave, etiqueta, tipo]  (tipo: text | dec | int)
const GRUPOS = [
    ['Identificación', [
        ['color', 'Color (opcional)', 'text'], ['talla_presentacion', 'Talla o presentación (opcional)', 'text'],
        ['codigo_barras', 'Código de barras (se genera si queda vacío)', 'text']]],
    // Costo y detal son obligatorios; mayor y gran mayor son opcionales, pero cada precio va con su cantidad «desde».
    // Se muestran en pares (precio | cantidad) y siempre visibles.
    ['Precios en USD', [
        ['precio_costo', 'Costo', 'dec'], ['precio_detal', 'Precio detal', 'dec'],
        ['precio_mayor', 'Precio mayor (opcional)', 'dec'], ['cantidad_mayor', 'Mayor desde (unidades)', 'int'],
        ['precio_gran_mayor', 'Precio gran mayor (opcional)', 'dec'], ['cantidad_gran_mayor', 'Gran mayor desde (unidades)', 'int']]],
    ['Stock', [['cantidad_inicial', 'Stock inicial', 'int'], ['cantidad_minima', 'Mínimo', 'int'], ['cantidad_maxima', 'Máximo', 'int']]],
];
const MAX_NUM = 1_000_000;

const PAGINA = 200;  // filas por tanda; el servidor acepta hasta 1000
const state = { items: [], hayMas: false, resumen: null, cargandoMas: false, admin: false, kVar: null, cache: new Map(), alerta: '', seqLista: 0, seqK: 0 };
let uid = 0, avisoT;

const nombreVar = (p) => [p.nombre, p.color, p.talla].filter(Boolean).join(' - ');
const etiqueta = (p) => `${nombreVar(p)} (${p.codigo_barras})`;
const fecha = (iso) => new Date(iso).toLocaleString('es-VE', { dateStyle: 'short', timeStyle: 'short', timeZone: 'America/Caracas' });
const plural = (n, uno, varios) => `${n} ${n === 1 ? uno : varios}`;

function aviso(msg, error = false) {
    const n = $('#aviso');
    n.textContent = msg; n.hidden = false;
    n.classList.toggle('error', error);
    n.setAttribute('aria-live', error ? 'assertive' : 'polite');
    clearTimeout(avisoT); avisoT = setTimeout(() => (n.hidden = true), error ? 7000 : 4500);
}

/** GET de lectura: devuelve la respuesta completa ({ data, truncado }). */
const consulta = (modo, params = {}) => {
    const qs = new URLSearchParams({ modo });
    for (const [k, v] of Object.entries(params)) if (v) qs.set(k, v);
    return api(`${API}?${qs}`);
};

function campo(id, texto, props) {
    return el('div', { className: 'field' }, el('label', { htmlFor: id, textContent: texto }), el('input', { id, ...props }));
}
function mostrarError(nodo, msg) {
    nodo.textContent = msg; nodo.hidden = !msg;
    if (!msg) $$('[aria-invalid]', nodo.closest('form')).forEach((x) => x.removeAttribute('aria-invalid'));
}
/** Muestra el error en el pie del diálogo y lleva el foco al campo culpable (abriendo su sección si está plegada). */
function falla(err, msg, input) {
    mostrarError(err, msg);
    if (input) {
        input.setAttribute('aria-invalid', 'true');
        const d = input.closest('details'); if (d) d.open = true;
        input.focus();
        input.scrollIntoView?.({ block: 'center' });
    }
}
function cargando(panel, on) {
    const w = $('.table-wrap', $(panel));
    w.setAttribute('aria-busy', String(on)); w.classList.toggle('cargando', on);
}
function nota(id, truncado, n) {
    const p = $(id); p.hidden = !truncado;
    if (truncado) p.textContent = `Se muestran los primeros ${n} resultados. Afina la búsqueda o los filtros para ver el resto.`;
}

//--- EXISTENCIAS ---//
const filtrosActivos = () => !!($('#fBuscar').value.trim() || $('#fSeccion').value || state.alerta);

const paramsLista = () => ({ q: $('#fBuscar').value.trim(), seccion: $('#fSeccion').value, alerta: state.alerta });

/** Primera página (o, con `mantener`, tantas filas como ya había: así un cambio de stock no te manda al inicio). */
async function cargarLista({ mantener = false } = {}) {
    const n = ++state.seqLista;                  // si llega una respuesta más vieja que la última pedida, se descarta
    const limite = mantener ? Math.min(Math.max(state.items.length, PAGINA), 1000) : PAGINA;
    cargando('#panExist', true);
    try {
        const [d, r] = await Promise.all([
            consulta('lista', { ...paramsLista(), limite, offset: '0' }),
            consulta('resumen', paramsLista()).catch(() => null),   // si el resumen falla, la lista igual se muestra
        ]);
        if (n !== state.seqLista) return;
        state.items = d.data; state.hayMas = !!d.hay_mas; state.resumen = r?.data || null;
        for (const p of state.items) state.cache.set(etiqueta(p), p);
        pintarLista();
    } catch (e) { if (n === state.seqLista) aviso(e.message, true); }
    finally { if (n === state.seqLista) cargando('#panExist', false); }
}

/** Siguiente tanda: se añade al final sin repintar lo que ya está en pantalla. */
async function cargarMas() {
    if (state.cargandoMas || !state.hayMas) return;
    const n = state.seqLista;                    // si cambian los filtros mientras tanto, la respuesta se descarta
    state.cargandoMas = true; pintarPie();
    try {
        const d = await consulta('lista', { ...paramsLista(), limite: PAGINA, offset: String(state.items.length) });
        if (n !== state.seqLista) return;
        const vistos = new Set(state.items.map((p) => p.id));
        const nuevos = d.data.filter((p) => !vistos.has(p.id));   // por si el inventario cambió entre páginas
        state.items.push(...nuevos); state.hayMas = !!d.hay_mas;
        for (const p of nuevos) state.cache.set(etiqueta(p), p);
        $('#filasInv').append(...nuevos.map(filaProducto));
    } catch (e) { if (n === state.seqLista) aviso(e.message, true); }
    finally { state.cargandoMas = false; if (n === state.seqLista) { pintarPie(); revisarCentinela(); } }
}

// Carga automática al acercarse al final; el botón «Cargar más» queda como respaldo (teclado, lectores de pantalla).
let observador;
function iniciarScrollInfinito() {
    const c = $('#centinelaInv');
    if (!c || !('IntersectionObserver' in window)) return;
    observador = new IntersectionObserver((es) => { if (es.some((x) => x.isIntersecting)) cargarMas(); }, { rootMargin: '400px 0px' });
    observador.observe(c);
}
/** Si tras añadir filas el centinela sigue a la vista (pantalla alta), el observador no vuelve a dispararse: se re-evalúa. */
function revisarCentinela() {
    if (!observador || !state.hayMas) return;
    observador.unobserve($('#centinelaInv')); observador.observe($('#centinelaInv'));
}

function celda(etq, props, ...hijos) {
    const td = el('td', props, ...hijos);
    td.setAttribute('data-label', etq);       // en móvil cada fila se convierte en tarjeta y usa esta etiqueta
    return td;
}
function celdaPrecios(p) {
    const td = celda('Precios', { className: 'precios' }, el('div', { textContent: `Detal ${usd(Number(p.precio_detal))}` }));
    if (p.precio_mayor > 0 && p.cantidad_mayor > 0) td.append(el('div', { textContent: `Mayor ${usd(Number(p.precio_mayor))} desde ${p.cantidad_mayor}` }));
    if (p.precio_gran_mayor > 0 && p.cantidad_gran_mayor > 0) td.append(el('div', { textContent: `Gran mayor ${usd(Number(p.precio_gran_mayor))} desde ${p.cantidad_gran_mayor}` }));
    return td;
}
function boton(icono, texto, fn) {
    const b = el('button', { type: 'button', title: texto });
    b.setAttribute('aria-label', texto);
    b.append(el('i', { className: icono }), el('span', { className: 'lbl', textContent: texto }));
    b.addEventListener('click', fn);
    return b;
}
function estadoStock(p) {
    if (Number(p.cantidad) <= 0) return ['agotado', 'Agotado', 'badge warn'];
    if (p.alerta === 'bajo') return ['bajo', 'Stock bajo', 'badge bajo'];
    if (p.alerta === 'alto') return ['alto', 'Stock alto', 'badge alto'];
    return null;
}

function filaProducto(p) {
    const est = estadoStock(p);
    const stock = celda('Stock', { className: 'n' }, el('span', { className: 'stock-num', textContent: String(p.cantidad) }));
    if (est) stock.append(el('span', { className: est[2], textContent: est[1] }));
    const nombre = celda('Producto', { className: 'celda-titulo' }, el('div', { className: 'prod-nombre', textContent: nombreVar(p) }),
        el('div', { className: 'muted', textContent: [p.marca, p.seccion].filter(Boolean).join(' - ') }));
    const acts = [boton('fas fa-clock-rotate-left', 'Ver kardex', () => verKardex(p))];
    // Salida y ajuste los ve todo el que entra aquí: quien no es admin los hace con un código de autorización.
    acts.unshift(
        boton('fas fa-arrow-right-from-bracket', 'Registrar salida', () => abrirMov(p, 'salida')),
        boton('fas fa-sliders', 'Ajustar stock', () => abrirMov(p, 'ajuste')));
    const tr = el('tr', est ? { className: est[0] } : {}, nombre, celda('Código', { textContent: p.codigo_barras }), stock, celdaPrecios(p));
    if (state.admin) tr.append(celda('Costo', { className: 'n', textContent: usd(Number(p.precio_costo)) }));
    tr.append(celda('Acciones', {}, el('div', { className: 'acts' }, ...acts)));
    return tr;
}

function pintarPie() {
    const total = state.resumen?.total;
    const mostrados = state.items.length;
    const hay = state.hayMas;
    $('#pieInv').hidden = !mostrados;
    $('#pieTxt').textContent = total != null ? `Mostrando ${mostrados} de ${total} productos` : `Mostrando ${mostrados} productos${hay ? ' (hay más)' : ''}`;
    const b = $('#masInv');
    b.hidden = !hay; b.disabled = state.cargandoMas;
    b.textContent = state.cargandoMas ? 'Cargando…' : 'Cargar más';
}

function pintarLista() {
    const filas = state.items.map(filaProducto);
    $('#filasInv').replaceChildren(...filas);
    const r = state.resumen;
    $('#contInv').textContent = r ? r.total : filas.length;
    const filtrado = filtrosActivos();
    $('#vacioInv').hidden = filas.length > 0;
    $('#vacioTxt').textContent = filtrado ? 'No hay productos con estos filtros. Prueba a quitar alguno.'
        : state.admin ? 'Aún no hay productos. Registra el primero con «Nuevo producto».' : 'Aún no hay productos registrados.';
    pintarPie();

    // Los totales vienen del servidor y cubren TODO el inventario filtrado, no solo lo cargado en pantalla.
    if (r && filas.length) {
        const partes = [plural(r.agotados, 'agotado', 'agotados'), `${r.bajos} en stock bajo`];
        if (state.admin && r.valor_costo != null) partes.push(`Valor a costo: ${usd(round2(r.valor_costo))}`);
        $('#resumenInv').textContent = partes.join(' · ');
    } else $('#resumenInv').textContent = '';
    revisarCentinela();
}

function fijarAlerta(v) {
    state.alerta = v;
    for (const b of $$('.filtro')) b.setAttribute('aria-pressed', String(b.dataset.alerta === v));
}

//--- KARDEX ---//
async function cargarKardex() {
    const desde = $('#kDesde').value, hasta = $('#kHasta').value;
    if (desde && hasta && desde > hasta) return aviso('La fecha «Desde» no puede ser posterior a «Hasta».', true);
    const n = ++state.seqK;
    cargando('#panKardex', true);
    try {
        const d = await consulta('kardex', { variante: state.kVar?.id, seccion: $('#kSeccion').value, tipo: $('#kTipo').value, desde, hasta });
        if (n !== state.seqK) return;
        const filas = d.data;
        $('#filasK').replaceChildren(...filas.map((m) => {
            const [nombre, signo] = TIPOS[m.tipo] || [m.tipo, 0];
            const prod = celda('Producto', { className: 'celda-titulo' }, el('div', { className: 'prod-nombre', textContent: [m.producto, m.color, m.talla].filter(Boolean).join(' - ') }));
            if (m.lote) prod.append(el('div', { className: 'muted', textContent: `Lote ${m.lote}` }));
            return el('tr', {},
                celda('Fecha', { textContent: fecha(m.creado_en) }), prod, celda('Movimiento', { textContent: nombre }),
                celda('Cantidad', { className: 'n ' + (signo > 0 ? 'entra' : 'sale'), textContent: `${signo > 0 ? '+' : '−'}${m.cantidad}` }),
                celda('Saldo', { className: 'n' }, String(m.saldo_nuevo), el('span', { className: 'saldo-flecha', textContent: ` (antes ${m.saldo_anterior})` })),
                celda('Costo', { className: 'n', textContent: m.costo_unitario == null ? '—' : usd(Number(m.costo_unitario)) }),
                celda('Usuario', { textContent: m.usuario || '—' }),
                celda('Detalle', { className: 'detalle-k', textContent: [m.motivo, m.referencia && `Ref. ${m.referencia}`].filter(Boolean).join(' - ') || '—' }));
        }));
        $('#contK').textContent = filas.length;
        $('#vacioK').hidden = filas.length > 0;
        nota('#notaK', !!d.truncado, filas.length);
    } catch (e) { if (n === state.seqK) aviso(e.message, true); }
    finally { if (n === state.seqK) cargando('#panKardex', false); }
}

function verKardex(p) {
    state.kVar = p;
    $('#kSeccion').value = '';                   // la variante ya acota el resultado; una sección distinta lo dejaría vacío
    $('#kQuitar').textContent = `Quitar filtro: ${nombreVar(p)}`;
    $('#kQuitar').hidden = false;
    cambiarTab('kardex');
}
function cambiarTab(cual, foco = false) {
    const k = cual === 'kardex';
    for (const [t, activo] of [[$('#tabExist'), !k], [$('#tabKardex'), k]]) {
        t.setAttribute('aria-selected', String(activo)); t.tabIndex = activo ? 0 : -1;
    }
    $('#panExist').hidden = k; $('#panKardex').hidden = !k;
    if (foco) (k ? $('#tabKardex') : $('#tabExist')).focus();
    if (k) cargarKardex();
}

//--- FILAS DINÁMICAS (variantes y líneas de llegada) ---//
/** Numera las filas y oculta «Quitar» cuando solo queda una (antes la primera fila podía quitarse al reabrir el diálogo). */
function renumerar(contenedor, etq) {
    const filas = [...$(contenedor).children];
    filas.forEach((fs, i) => {
        $('legend', fs).textContent = `${etq} ${i + 1}`;
        $('.quitar', fs).hidden = filas.length === 1;
    });
}
function botonQuitar(fs, contenedor, etq, alQuitar) {
    const q = el('button', { type: 'button', className: 'btn btn-ghost quitar', textContent: `Quitar ${etq.toLowerCase()}` });
    q.addEventListener('click', () => { fs.remove(); renumerar(contenedor, etq); alQuitar?.(); });
    return q;
}
function agregarFila(contenedor, crear, etq) {
    const fs = crear();
    $(contenedor).append(fs);
    renumerar(contenedor, etq);
    return fs;
}
function leerFila(fs) {
    const v = {};
    for (const inp of fs.querySelectorAll('[data-k]')) {
        if (inp.disabled) continue;
        const val = inp.type === 'checkbox' ? inp.checked : inp.value.trim();
        if (val === '' || val === false) continue;
        v[inp.getAttribute('data-k')] = inp.type === 'number' ? Number(val) : val;
    }
    return v;
}

//--- PRODUCTO NUEVO ---//
function filaVariante() {
    const n = ++uid;
    const fs = el('fieldset', { className: 'vrow' }, el('legend'));
    for (const [titulo, campos] of GRUPOS) {
        const cont = el('div', { className: 'grupo-campos' });
        for (const [k, texto, tipo] of campos) {
            const props = { name: k, type: tipo === 'text' ? 'text' : 'number' };
            if (tipo === 'text') props.maxLength = k === 'codigo_barras' ? 32 : 40;
            else Object.assign(props, { min: k === 'precio_detal' ? 0.01 : 0, max: MAX_NUM, step: tipo === 'dec' ? '0.01' : '1', inputMode: tipo === 'dec' ? 'decimal' : 'numeric' });
            if (k === 'precio_costo' || k === 'precio_detal') Object.assign(props, { required: true, min: 0.01 });
            const f = campo(`v${n}${k}`, texto, props);
            $('input', f).setAttribute('data-k', k);
            if (k === 'codigo_barras') avisoCodigo(f);
            cont.append(f);
        }
        const grupo = el('div', { className: 'grupo' }, el('h3', { className: 'grupo-t', textContent: titulo }), cont);
        if (titulo.startsWith('Precios')) {
            cont.classList.add('precios-grid');
            const aviso = el('p', { className: 'hint alerta', hidden: true });
            aviso.setAttribute('aria-live', 'polite');
            cont.addEventListener('input', () => avisarPrecios(fs, aviso));
            grupo.append(aviso);
        }
        fs.append(grupo);
    }
    const lotes = el('input', { id: `v${n}lotes`, type: 'checkbox' });
    lotes.setAttribute('data-k', 'maneja_lotes');
    const lote = campo(`v${n}lote`, 'Lote del stock inicial', { type: 'text', maxLength: 40, disabled: true });
    const venc = campo(`v${n}venc`, 'Vencimiento', { type: 'date', disabled: true });
    $('input', lote).setAttribute('data-k', 'lote'); $('input', venc).setAttribute('data-k', 'vencimiento');
    const loteBox = el('div', { className: 'grupo-campos', hidden: true }, lote, venc);
    lotes.addEventListener('change', () => { $('input', lote).disabled = $('input', venc).disabled = !lotes.checked; loteBox.hidden = !lotes.checked; });
    fs.append(el('div', { className: 'grupo' }, el('h3', { className: 'grupo-t', textContent: 'Lotes' }),
        el('div', { className: 'check' }, lotes, el('label', { htmlFor: `v${n}lotes`, textContent: 'Maneja lotes y vencimiento' })), loteBox));
    fs.append(botonQuitar(fs, '#variantes', 'Variante'));
    return fs;
}

//--- CÓDIGO DE BARRAS REPETIDO ---//
/** Consulta si el código ya lo usa otra variante (activa o no). Devuelve la variante o null. */
async function buscarCodigo(codigo) {
    const { data } = await consulta('codigo', { q: codigo });
    return data[0] || null;
}
/** Revisa el código y deja el aviso rojo bajo el campo. Si la consulta falla no molesta: el servidor lo valida al guardar. */
async function revisarCodigo(input, aviso) {
    const q = input.value.trim();
    aviso.hidden = true; aviso.textContent = '';
    if (!q) return null;
    try {
        const p = await buscarCodigo(q);
        if (!p || input.value.trim() !== q) return null;          // libre, o la persona ya lo cambió mientras se consultaba
        aviso.textContent = p.activo === false
            ? `Este código ya existe en «${nombreVar(p)}», que está desactivado.`
            : `Este código ya existe en «${nombreVar(p)}» (stock: ${p.cantidad}). Para sumar unidades usa «Registrar llegada».`;
        aviso.hidden = false;
        return p;
    } catch { return null; }
}
function avisoCodigo(campoDiv) {
    const input = $('input', campoDiv), aviso = el('p', { className: 'hint alerta', hidden: true });
    aviso.setAttribute('aria-live', 'polite');
    campoDiv.append(aviso);
    input.addEventListener('input', () => { aviso.hidden = true; aviso.textContent = ''; });
    input.addEventListener('change', () => revisarCodigo(input, aviso));
    // El lector de códigos termina con Enter: comprueba el código en vez de enviar el formulario a medio llenar.
    input.addEventListener('keydown', async (e) => {
        if (e.key !== 'Enter') return;
        e.preventDefault();
        if (!(await revisarCodigo(input, aviso))) $('[data-k="precio_costo"]', input.closest('fieldset'))?.focus();
    });
}

/** Aviso no bloqueante: un precio por debajo del costo suele ser un error de digitación. */
const CLAVES_NUEVO = { costo: 'precio_costo', detal: 'precio_detal', mayor: 'precio_mayor', gran: 'precio_gran_mayor' };
function avisarPrecios(fs, nodo, k = CLAVES_NUEVO) {
    const num = (clave) => Number($(`[data-k="${clave}"]`, fs).value) || 0, costo = num(k.costo);
    const bajos = [[k.detal, 'detal'], [k.mayor, 'mayor'], [k.gran, 'gran mayor']]
        .filter(([clave]) => costo > 0 && num(clave) > 0 && num(clave) < costo).map(([, etq]) => etq);
    nodo.hidden = !bajos.length;
    nodo.textContent = bajos.length ? `Revisa: el precio ${bajos.join(' y ')} está por debajo del costo.` : '';
}

const etiquetaDe = (inp) => (inp.labels?.[0]?.textContent || inp.name || 'campo').replace(/\s*\(.*\)\s*$/, '');

async function guardarProducto(e) {
    e.preventDefault();
    const err = $('#errProd'); mostrarError(err, '');
    const f = e.target.elements;
    if (!f.nombre.value.trim()) return falla(err, 'Escribe el nombre del producto.', f.nombre);
    if (!f.seccion_id.value) return falla(err, 'Elige la sección.', f.seccion_id);
    const variantes = [], colores = new Set(), barras = new Set();
    for (const [i, fs] of [...$('#variantes').children].entries()) {
        const pre = `Variante ${i + 1}: `, inp = (k) => $(`[data-k="${k}"]`, fs);
        // novalidate desactiva el aviso del navegador, pero checkValidity() sigue aplicando min/max/step/required
        const malo = $$('input', fs).find((x) => !x.disabled && !x.checkValidity());
        if (malo) return falla(err, malo.validity.valueMissing ? `${pre}indica ${etiquetaDe(malo).toLowerCase()}.` : `${pre}${etiquetaDe(malo)}: ${malo.validationMessage}`, malo);
        const v = leerFila(fs);
        if (v.codigo_barras) {                    // mismo aviso que al salir del campo, ahora bloqueando el guardado
            const cod = inp('codigo_barras'), aviso = $('.hint.alerta', cod.closest('.field'));
            if (await revisarCodigo(cod, aviso)) return falla(err, `${pre}${aviso.textContent}`, cod);
        }
        for (const [precio, cant, etq] of [['precio_mayor', 'cantidad_mayor', 'mayor'], ['precio_gran_mayor', 'cantidad_gran_mayor', 'gran mayor']]) {
            if (!(v[precio] > 0)) delete v[precio];          // un 0 escrito equivale a «sin precio por volumen»
            if (!(v[cant] > 0)) delete v[cant];
            if ((precio in v) !== (cant in v)) return falla(err, `${pre}el precio ${etq} y su cantidad «desde» se indican juntos.`, inp(precio in v ? cant : precio));
        }
        if (v.precio_mayor > v.precio_detal) return falla(err, `${pre}el precio mayor no puede superar al precio detal.`, inp('precio_mayor'));
        if (v.precio_gran_mayor > (v.precio_mayor ?? v.precio_detal)) return falla(err, `${pre}el precio gran mayor no puede superar al precio ${v.precio_mayor ? 'mayor' : 'detal'}.`, inp('precio_gran_mayor'));
        if (v.cantidad_gran_mayor <= v.cantidad_mayor) return falla(err, `${pre}«gran mayor» debe empezar en una cantidad superior a la de «mayor».`, inp('cantidad_gran_mayor'));
        if (v.cantidad_minima > v.cantidad_maxima) return falla(err, `${pre}el mínimo no puede ser mayor que el máximo.`, inp('cantidad_minima'));
        if (v.maneja_lotes && v.cantidad_inicial > 0 && !(v.lote && v.vencimiento)) return falla(err, `${pre}indica lote y vencimiento del stock inicial.`, inp(v.lote ? 'vencimiento' : 'lote'));
        const clave = `${(v.color || '').toLowerCase()}|${(v.talla_presentacion || '').toLowerCase()}`;
        if (colores.has(clave)) return falla(err, `${pre}repite el color y la talla de otra variante.`, inp('color'));
        colores.add(clave);
        if (v.codigo_barras) {
            if (barras.has(v.codigo_barras)) return falla(err, `${pre}el código de barras está repetido en otra variante.`, inp('codigo_barras'));
            barras.add(v.codigo_barras);
        }
        variantes.push(v);
    }
    await enviar(e.target, err, { accion: 'crear', producto: { nombre: f.nombre.value.trim(), marca: f.marca.value.trim(), seccion_id: Number(f.seccion_id.value) }, variantes });
}

//--- LLEGADA ---//
function filaLinea() {
    const n = ++uid;
    const fs = el('fieldset', { className: 'vrow' }, el('legend'));
    const dl = el('datalist', { id: `dl${n}` });                 // una lista de sugerencias por línea: ya no se pisan entre sí
    const prod = campo(`l${n}p`, 'Producto o código de barras', { type: 'text', autocomplete: 'off', placeholder: 'Escribe o escanea' });
    prod.classList.add('ancho');
    const hint = el('div', { className: 'hint ancho', hidden: true });
    const cant = campo(`l${n}c`, 'Cantidad', { type: 'number', min: 1, max: 100000, step: '1', inputMode: 'numeric' });
    const costo = campo(`l${n}k`, 'Costo unitario (USD)', { type: 'number', min: 0.01, max: MAX_NUM, step: '0.01', inputMode: 'decimal' });
    const lote = campo(`l${n}l`, 'Lote', { type: 'text', maxLength: 40 });
    const venc = campo(`l${n}v`, 'Vencimiento', { type: 'date' });
    lote.hidden = venc.hidden = true;
    // Precios de venta de la variante: salen con los valores actuales y se cambia solo lo que haya variado.
    // Detal obligatorio; mayor y gran mayor opcionales (cada precio con su cantidad «desde»). Se envían completos.
    const precios = el('div', { className: 'grupo', hidden: true }, el('h3', { className: 'grupo-t', textContent: 'Precios de venta en USD (cambia solo lo que haya variado)' }));
    const gridP = el('div', { className: 'grupo-campos precios-grid' });
    const avisoP = el('p', { className: 'hint alerta', hidden: true });
    avisoP.setAttribute('aria-live', 'polite');
    const camposP = {};
    for (const [k, texto, dec] of [['pd', 'Precio detal', 1], ['pm', 'Precio mayor (opcional)', 1], ['cm', 'Mayor desde (unidades)', 0],
        ['pg', 'Precio gran mayor (opcional)', 1], ['cg', 'Gran mayor desde (unidades)', 0]]) {
        const f = campo(`l${n}${k}`, texto, { type: 'number', min: 0, max: MAX_NUM, step: dec ? '0.01' : '1', inputMode: dec ? 'decimal' : 'numeric', disabled: true });
        camposP[k] = $('input', f); camposP[k].setAttribute('data-k', k);
        gridP.append(f);
    }
    precios.append(gridP, avisoP);
    const i = { p: $('input', prod), c: $('input', cant), k: $('input', costo), l: $('input', lote), v: $('input', venc) };
    for (const [k, x] of Object.entries(i)) x.setAttribute('data-k', k);
    i.p.setAttribute('list', dl.id);
    i.l.disabled = i.v.disabled = true;
    const CLAVES_LLEGADA = { costo: 'k', detal: 'pd', mayor: 'pm', gran: 'pg' };
    const alertar = () => avisarPrecios(fs, avisoP, CLAVES_LLEGADA);
    gridP.addEventListener('input', alertar);
    i.k.addEventListener('input', alertar);

    let timer, seq = 0, auto = '';
    const aplicar = (item) => {
        const lotes = !!item?.maneja_lotes;
        i.l.disabled = i.v.disabled = lote.hidden = venc.hidden = !lotes;
        if (!lotes) i.l.value = i.v.value = '';
        const ult = Number(item?.precio_costo);
        hint.hidden = !item;
        hint.textContent = item ? [`Stock actual: ${item.cantidad}`, ult > 0 && `Último costo: ${usd(ult)}`, lotes && 'Maneja lotes y vencimiento'].filter(Boolean).join(' · ') : '';
        // autocompleta el costo, pero sin pisar uno que la persona escribió a mano
        if (item && ult > 0 && (!i.k.value || i.k.value === auto)) { auto = String(item.precio_costo); i.k.value = auto; }
        // precios de venta: se cargan con los vigentes del producto elegido (y se vacían si se borra la selección)
        precios.hidden = !item;
        const actuales = { pd: item?.precio_detal, pm: item?.precio_mayor, cm: item?.cantidad_mayor, pg: item?.precio_gran_mayor, cg: item?.cantidad_gran_mayor };
        for (const [k, x] of Object.entries(camposP)) { x.disabled = !item; x.value = Number(actuales[k]) > 0 ? String(actuales[k]) : ''; }
        alertar();
        totalizar();
    };
    const buscar = async () => {
        const q = i.p.value.trim();
        if (q.length < 2) return null;
        const mi = ++seq;
        try {
            const { data } = await consulta('lista', { q });
            if (mi !== seq) return null;
            data.forEach((p) => state.cache.set(etiqueta(p), p));
            dl.replaceChildren(...data.map((p) => el('option', { value: etiqueta(p) })));
            return data;
        } catch { return null; }
    };
    i.p.addEventListener('input', () => {
        clearTimeout(timer);
        const item = state.cache.get(i.p.value);
        aplicar(item || null);
        if (!item) timer = setTimeout(buscar, 300);
    });
    // El lector de códigos de barras termina con Enter: sin esto enviaba el formulario a medio llenar.
    i.p.addEventListener('keydown', async (e) => {
        if (e.key !== 'Enter') return;
        e.preventDefault();
        clearTimeout(timer);
        let item = state.cache.get(i.p.value);
        if (!item) {
            const r = await buscar();
            // un código completo gana aunque otros productos lo contengan dentro del suyo
            const q = i.p.value.trim().toLowerCase();
            const unico = r?.find((p) => String(p.codigo_barras ?? '').toLowerCase() === q) ?? (r?.length === 1 ? r[0] : null);
            if (unico) { i.p.value = etiqueta(unico); item = unico; }
        }
        if (item) { aplicar(item); i.c.focus(); }
        else aviso('No se encontró un único producto con ese texto o código.', true);
    });
    fs.append(el('div', { className: 'grupo-campos' }, prod, hint, cant, costo, lote, venc), precios, dl, botonQuitar(fs, '#lineas', 'Producto', totalizar));
    return fs;
}

function totalizar() {
    let uds = 0, total = 0;
    for (const fs of $('#lineas').children) {
        const c = Number($('[data-k="c"]', fs).value), k = Number($('[data-k="k"]', fs).value);
        if (c > 0) { uds += c; if (k > 0) total += c * k; }
    }
    $('#totalLlegada').textContent = `${plural(uds, 'unidad', 'unidades')} · Total: ${usd(round2(total))}`;
}

/** Devuelve el id del proveedor, creándolo solo si no existe (antes un reintento tras un fallo lo volvía a crear y chocaba). */
async function asegurarProveedor(nombre) {
    const buscar = () => [...$('#lProv').options].find((o) => o.value && o.textContent.trim().toLowerCase() === nombre.toLowerCase());
    let op = buscar();
    if (!op) { await api(API, { accion: 'proveedor', nombre }); await cargarProveedores(); op = buscar(); }
    if (!op) return '';
    $('#lProv').value = op.value; $('#lProv').disabled = false; $('#lNuevoProv').value = '';
    return op.value;
}

async function guardarLlegada(e) {
    e.preventDefault();
    const err = $('#errLleg'); mostrarError(err, '');
    const lineas = [];
    for (const [i, fs] of [...$('#lineas').children].entries()) {
        const pre = `Línea ${i + 1}: `, inp = (k) => $(`[data-k="${k}"]`, fs);
        const v = leerFila(fs), item = state.cache.get(v.p || '');
        if (!item) return falla(err, `${pre}elige un producto de la lista.`, inp('p'));
        if (!Number.isInteger(v.c) || v.c < 1) return falla(err, `${pre}la cantidad debe ser un entero mayor que cero.`, inp('c'));
        if (!(v.k > 0)) return falla(err, `${pre}indica el costo unitario.`, inp('k'));
        if (item.maneja_lotes && !(v.l && v.v)) return falla(err, `${pre}indica lote y vencimiento.`, inp(v.l ? 'v' : 'l'));
        if (!(v.pd > 0)) return falla(err, `${pre}indica el precio detal.`, inp('pd'));
        for (const [pk, ck, etq] of [['pm', 'cm', 'mayor'], ['pg', 'cg', 'gran mayor']]) {
            if (!(v[pk] > 0)) delete v[pk];                  // un 0 o un campo vacío equivale a «sin precio por volumen»
            if (!(v[ck] > 0)) delete v[ck];
            if ((pk in v) !== (ck in v)) return falla(err, `${pre}el precio ${etq} y su cantidad «desde» se indican juntos.`, inp(pk in v ? ck : pk));
        }
        if (v.pm > v.pd) return falla(err, `${pre}el precio mayor no puede superar al precio detal.`, inp('pm'));
        if (v.pg > (v.pm ?? v.pd)) return falla(err, `${pre}el precio gran mayor no puede superar al precio ${v.pm ? 'mayor' : 'detal'}.`, inp('pg'));
        if (v.cg <= v.cm) return falla(err, `${pre}«gran mayor» debe empezar en una cantidad superior a la de «mayor».`, inp('cg'));
        lineas.push({
            variante_id: item.id, cantidad: v.c, costo: v.k, lote: v.l, vencimiento: v.v,
            precio_detal: v.pd, precio_mayor: v.pm, cantidad_mayor: v.cm, precio_gran_mayor: v.pg, cantidad_gran_mayor: v.cg,
        });
    }
    await enviar(e.target, err, async () => {
        const nuevo = $('#lNuevoProv').value.trim();
        const prov = nuevo ? await asegurarProveedor(nuevo) : $('#lProv').value;
        return { accion: 'llegada', proveedor_id: prov ? Number(prov) : null, numero_factura: $('#lFact').value.trim(), lineas };
    });
}

//--- SALIDA / AJUSTE ---//
let movActual = null;
const restaStock = () => movActual.tipo === 'salida' || $('#mSentido').value === 'salida';
function previewMov() {
    if (!movActual) return;
    const cant = Number($('#mCant').value), stock = Number(movActual.p.cantidad), out = $('#movPreview');
    const valida = Number.isInteger(cant) && cant >= 1;
    const nuevo = stock + (restaStock() ? -cant : cant);
    out.textContent = !valida ? '' : nuevo < 0 ? `Solo hay ${stock} en stock: no se pueden restar ${cant}.` : `Stock después del movimiento: ${nuevo}`;
    out.classList.toggle('mal', valida && nuevo < 0);
}
function abrirMov(p, tipo) {
    movActual = { p, tipo };
    const ajuste = tipo === 'ajuste';
    $('#hMov').textContent = ajuste ? 'Ajustar stock' : 'Registrar salida';
    $('#btnMov').textContent = !state.admin ? 'Pedir autorización' : ajuste ? 'Registrar ajuste' : 'Registrar salida';
    $('#movProducto').textContent = `${nombreVar(p)} — stock actual: ${p.cantidad}`;
    $('#filaSentido').hidden = !ajuste;
    $('#mMotivo').replaceChildren(...MOTIVOS[tipo].map((m) => el('option', { value: m, textContent: m })));
    $('#formMov').reset(); mostrarError($('#errMov'), '');
    previewMov();
    $('#dlgMov').showModal();
}

async function guardarMov(e) {
    e.preventDefault();
    const err = $('#errMov'); mostrarError(err, '');
    const cant = Number($('#mCant').value), detalle = $('#mDetalle').value.trim(), motivo = $('#mMotivo').value;
    if (!Number.isInteger(cant) || cant < 1) return falla(err, 'La cantidad debe ser un entero mayor que cero.', $('#mCant'));
    if (motivo === 'Otro' && detalle.length < 3) return falla(err, 'Describe el motivo en el detalle.', $('#mDetalle'));
    const cuerpo = {
        accion: movActual.tipo, variante_id: movActual.p.id, cantidad: cant,
        motivo: motivo === 'Otro' ? detalle : detalle ? `${motivo} - ${detalle}` : motivo,
        ...(movActual.tipo === 'ajuste' ? { sentido: $('#mSentido').value } : {}),
    };
    if (state.admin) return enviar(e.target, err, cuerpo);
    if (restaStock() && Number(movActual.p.cantidad) - cant < 0) return falla(err, `Solo hay ${movActual.p.cantidad} en stock: no se pueden restar ${cant}.`, $('#mCant'));
    await enviarConAutorizacion(e.target, cuerpo);
}

/** Quien no es admin: solicita el código a un admin y la operación se ejecuta al escribirlo (js/autorizacion.js). */
async function enviarConAutorizacion(form, cuerpo) {
    const { p, tipo } = movActual, sentido = tipo === 'ajuste' ? cuerpo.sentido : 'salida';
    const resumen = `${tipo === 'ajuste' ? `Ajuste de ${sentido}` : 'Salida'} de ${cuerpo.cantidad} × ${nombreVar(p)} (stock actual: ${p.cantidad})`;
    form.closest('dialog').close();
    try {
        const d = await conAutorizacion({
            accion: tipo, objetivo: p.id, detalle: { cantidad: cuerpo.cantidad, sentido },
            titulo: tipo === 'ajuste' ? 'Ajustar stock' : 'Registrar salida', motivo: cuerpo.motivo, resumen,
            ejecutar: (autorizacion) => api(API, { ...cuerpo, autorizacion }),
        });
        if (!d) return;                          // canceló la solicitud
        aviso(d.message || 'Listo.');
        await Promise.all([cargarLista({ mantener: true }), $('#panKardex').hidden ? null : cargarKardex()]);
    } catch (x) { aviso(x.message, true); }
}

//--- ENVÍO COMÚN ---//
/** `cuerpo` puede ser un objeto o una función (async) que lo calcula; así el botón ya está bloqueado mientras se prepara. */
async function enviar(form, err, cuerpo) {
    const btn = $('[type="submit"]', form), txt = btn.textContent;
    btn.disabled = true; btn.textContent = 'Guardando…';
    try {
        const d = await api(API, typeof cuerpo === 'function' ? await cuerpo() : cuerpo);
        form.closest('dialog').close();
        aviso(d.message || 'Listo.');
        await Promise.all([cargarLista({ mantener: true }), $('#panKardex').hidden ? null : cargarKardex()]);
    } catch (x) { mostrarError(err, x.message); }
    finally { btn.disabled = false; btn.textContent = txt; }
}

//--- ARRANQUE ---//
async function cargarProveedores() {
    const { data } = await consulta('proveedores');
    $('#lProv').replaceChildren(el('option', { value: '', textContent: 'Sin proveedor' }), ...data.map((p) => el('option', { value: p.id, textContent: p.nombre })));
}

async function init() {
    if (window.Auth && !(await window.Auth.listo)) return;
    state.admin = !!window.Auth?.tieneNivel('admin');
    try {
        const { data: secciones } = await consulta('secciones');
        for (const s of secciones) for (const id of ['#fSeccion', '#pSec', '#kSeccion']) $(id).append(el('option', { value: s.id, textContent: s.nombre }));
        if (state.admin) await cargarProveedores();
    } catch (e) { aviso(e.message, true); }
    $('#kTipo').append(...Object.entries(TIPOS).map(([v, [t]]) => el('option', { value: v, textContent: t })));

    let t;
    $('#fBuscar').addEventListener('input', () => { clearTimeout(t); t = setTimeout(cargarLista, 300); });
    $('#fSeccion').addEventListener('change', cargarLista);
    for (const b of $$('.filtro')) b.addEventListener('click', () => { fijarAlerta(b.dataset.alerta); cargarLista(); });
    for (const id of ['#kSeccion', '#kTipo', '#kDesde', '#kHasta']) $(id).addEventListener('change', cargarKardex);
    $('#kDesde').addEventListener('change', () => { $('#kHasta').min = $('#kDesde').value; });
    $('#kHasta').addEventListener('change', () => { $('#kDesde').max = $('#kHasta').value; });
    $('#kQuitar').addEventListener('click', () => { state.kVar = null; $('#kQuitar').hidden = true; cargarKardex(); });
    $('#tabExist').addEventListener('click', () => cambiarTab('exist'));
    $('#tabKardex').addEventListener('click', () => cambiarTab('kardex'));
    $('.tabs').addEventListener('keydown', (e) => {
        const enKardex = $('#tabKardex').getAttribute('aria-selected') === 'true';
        const sig = { ArrowLeft: !enKardex, ArrowRight: !enKardex, Home: false, End: true }[e.key];
        if (sig === undefined) return;
        e.preventDefault(); cambiarTab(sig ? 'kardex' : 'exist', true);
    });
    $('#aviso').addEventListener('click', () => ($('#aviso').hidden = true));
    document.addEventListener('click', (e) => { if (e.target.closest('[data-cerrar]')) e.target.closest('dialog').close(); });
    document.addEventListener('input', (e) => { if (e.target.closest?.('dialog')) e.target.removeAttribute('aria-invalid'); });
    // Cerrar el diálogo pequeño al pulsar fuera (no hay nada que perder). Exige que el clic también empiece fuera,
    // para no cerrarlo al soltar el ratón tras seleccionar texto dentro de un campo.
    const dlgMov = $('#dlgMov'); let pulsoFuera = false;
    dlgMov.addEventListener('mousedown', (e) => { pulsoFuera = e.target === dlgMov; });
    dlgMov.addEventListener('click', (e) => { if (pulsoFuera && e.target === dlgMov) dlgMov.close(); });

    $('#btnNuevo')?.addEventListener('click', () => {
        $('#formProducto').reset(); mostrarError($('#errProd'), '');
        $('#variantes').replaceChildren();
        agregarFila('#variantes', filaVariante, 'Variante');
        $('#dlgProducto').showModal();
    });
    $('#btnOtraVar')?.addEventListener('click', () => { const fs = agregarFila('#variantes', filaVariante, 'Variante'); $('input', fs).focus(); });
    $('#formProducto').addEventListener('submit', guardarProducto);

    $('#btnLlegada')?.addEventListener('click', () => {
        $('#formLlegada').reset(); mostrarError($('#errLleg'), '');
        $('#lProv').disabled = false;
        $('#lineas').replaceChildren();
        agregarFila('#lineas', filaLinea, 'Producto');
        totalizar();
        $('#dlgLlegada').showModal();
    });
    $('#btnOtraLinea')?.addEventListener('click', () => { const fs = agregarFila('#lineas', filaLinea, 'Producto'); $('input', fs).focus(); totalizar(); });
    $('#lineas').addEventListener('input', totalizar);
    $('#lNuevoProv').addEventListener('input', (e) => { $('#lProv').disabled = !!e.target.value.trim(); });   // el proveedor nuevo manda: evita elegir dos a la vez
    $('#formLlegada').addEventListener('submit', guardarLlegada);

    $('#mCant').addEventListener('input', previewMov);
    $('#mSentido').addEventListener('change', previewMov);
    $('#formMov').addEventListener('submit', guardarMov);

    $('#masInv').addEventListener('click', cargarMas);
    iniciarScrollInfinito();
    await cargarLista();
}

init();
