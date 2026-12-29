"""/api/inventario

GET (cualquier sesión activa):
    ?q=texto | código de barras          -> búsqueda para facturación (sin costos)
GET (encargado, admin, sysadmin):
    ?modo=lista    [&seccion=&q=&alerta=bajo|alto|agotado]
    ?modo=kardex   [&variante=&tipo=&usuario=&seccion=&desde=&hasta=]
    ?modo=codigo&q=…   (¿ya existe ese código de barras?)
    ?modo=secciones | ?modo=proveedores
POST (solo admin y sysadmin), JSON {"accion": ...}:
    crear | llegada | salida | ajuste | proveedor
    «llegada» admite, por línea, precio_detal / precio_mayor + cantidad_mayor / precio_gran_mayor + cantidad_gran_mayor
    para actualizar los precios de venta de la variante en la misma transacción.
    «salida» y «ajuste» también los puede hacer cualquier otro rol con {"autorizacion": {"id", "codigo"}}
    (código de un solo uso que aprueba un admin; ver api/_autorizaciones.py).
El stock solo cambia mediante funciones SQL (inv_mover): el kardex siempre queda registrado.
"""
import json
import math
import os
import re
import sys
from datetime import date, timedelta
from decimal import ROUND_HALF_UP, Decimal
from http.server import BaseHTTPRequestHandler
from urllib.parse import parse_qs, urlparse

import requests

sys.path.insert(0, os.path.dirname(__file__))
import _autorizaciones as aut  # noqa: E402
import _comun as c  # noqa: E402

MAX_BODY = 64 * 1024
CLAVES_PRECIO = ("precio_detal", "precio_mayor", "cantidad_mayor", "precio_gran_mayor", "cantidad_gran_mayor")
PAGINA_LISTA = 200         # filas por página por defecto
MAX_PAGINA_LISTA = 1000    # tope que el cliente puede pedir (p. ej. al recargar lo ya mostrado)
MAX_OFFSET_LISTA = 200_000
LIMITE_KARDEX = 300
TIPOS = {"REGISTRO", "LLEGADA", "SALIDA_VENTA", "SALIDA_OTRO", "AJUSTE_ENTRADA",
         "AJUSTE_SALIDA", "DEVOLUCION_CLIENTE", "DEVOLUCION_PROVEEDOR"}
UUID_RE = re.compile(r"^[0-9a-fA-F-]{36}$")
FECHA_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
COLS_BUSQUEDA = ("id,nombre,marca,color,talla,cantidad,precio_detal,precio_mayor,precio_gran_mayor,"
                 "cantidad_mayor,cantidad_gran_mayor,codigo_barras,imagen")
COLS_LISTA = COLS_BUSQUEDA + ",producto_id,seccion,seccion_id,cantidad_minima,cantidad_maxima,maneja_lotes,alerta"

MENSAJES = {
    "lote_requerido": "Este producto maneja lotes: indica el lote y la fecha de vencimiento.",
    "variante_no_encontrada": "La variante no existe o está inactiva.",
    "cantidad_invalida": "La cantidad debe ser un número entero mayor que cero.",
    "variantes_requeridas": "Agrega al menos una variante.",
    "lineas_requeridas": "Agrega al menos una línea.",
    "maximo_imagenes": "Cada variante admite hasta 4 imágenes.",
    "23505": "Ya existe un registro con ese código de barras o con esa combinación de color y talla.",
    "23514": "Algún valor no cumple las reglas (precios, cantidades o motivo).",
    "22P02": "Algún dato tiene un formato inválido.",
    "23503": "Una referencia (sección, proveedor o variante) no existe.",
}


def _traducir(texto):
    m = re.search(r'stock_insuficiente:([^"\\]+)', texto)
    if m:
        return f"Stock insuficiente: {m.group(1).strip()}."
    for clave, msg in MENSAJES.items():
        if clave in texto:
            return msg
    return None


def _rpc(nombre, params):
    r = c._http.post(f"{c.SUPABASE_URL}/rest/v1/rpc/{nombre}", json=params,
                     headers=c._hdr_servicio(), timeout=c.TIMEOUT)
    if r.status_code not in (200, 204):
        print(f"[inventario] rpc {nombre} {r.status_code}: {r.text[:400]}", file=sys.stderr)
        if r.status_code >= 500:
            raise c.ErrorPeticion(502, "No se pudo completar la operación. Inténtalo de nuevo.")
        raise c.ErrorPeticion(409 if "stock_insuficiente" in r.text else 400,
                              _traducir(r.text) or "No se pudo completar la operación.")
    return r


def _leer(tabla, params, insertar=None):
    if insertar is None:
        r = c._http.get(f"{c.SUPABASE_URL}/rest/v1/{tabla}", params=params,
                        headers=c._hdr_servicio(), timeout=c.TIMEOUT)
    else:
        r = c._http.post(f"{c.SUPABASE_URL}/rest/v1/{tabla}", json=insertar,
                         headers={**c._hdr_servicio(), "Prefer": "return=representation"}, timeout=c.TIMEOUT)
    if r.status_code not in (200, 201):
        print(f"[inventario] {tabla} {r.status_code}: {r.text[:400]}", file=sys.stderr)
        raise c.ErrorPeticion(400 if r.status_code == 409 else 502,
                              _traducir(r.text) or "No se pudo completar la operación.")
    return r.json()


# ── Validación ──────────────────────────────────────────────────────────────
def _entero(v, nombre, minimo=1, maximo=1_000_000, obligatorio=True):
    if v in (None, ""):
        if obligatorio:
            raise c.ErrorPeticion(400, f"Indica {nombre}.")
        return None
    if isinstance(v, bool) or not isinstance(v, (int, float, str)):
        raise c.ErrorPeticion(400, f"Valor inválido en {nombre}.")
    try:
        f = float(v)
    except ValueError:
        raise c.ErrorPeticion(400, f"Valor inválido en {nombre}.") from None
    if not math.isfinite(f) or f != int(f) or not (minimo <= f <= maximo):
        raise c.ErrorPeticion(400, f"Valor inválido en {nombre}.")
    return int(f)


def _numero(v, nombre, minimo=0.01, maximo=1_000_000):
    if isinstance(v, bool) or not isinstance(v, (int, float, str)):
        raise c.ErrorPeticion(400, f"Valor inválido en {nombre}.")
    try:
        f = float(v)
    except ValueError:
        raise c.ErrorPeticion(400, f"Valor inválido en {nombre}.") from None
    if not math.isfinite(f) or not (minimo <= f <= maximo):
        raise c.ErrorPeticion(400, f"Valor inválido en {nombre}.")
    return float(Decimal(str(f)).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP))   # half-up, igual que el cliente


def _texto(v, nombre, maximo, obligatorio=True, minimo=1):
    s = (v or "").strip() if isinstance(v, str) or v is None else None
    if s is None:
        raise c.ErrorPeticion(400, f"Valor inválido en {nombre}.")
    if not s and not obligatorio:
        return None
    if len(s) < minimo or len(s) > maximo:
        raise c.ErrorPeticion(400, f"{nombre[0].upper() + nombre[1:]}: entre {minimo} y {maximo} caracteres.")
    return s


def _fecha(v, nombre="la fecha"):
    """AAAA-MM-DD real (rechaza 2026-02-30, que pasaba la expresión regular)."""
    if not isinstance(v, str) or not FECHA_RE.match(v):
        raise c.ErrorPeticion(400, f"Fecha inválida en {nombre}.")
    try:
        return date.fromisoformat(v)
    except ValueError:
        raise c.ErrorPeticion(400, f"Fecha inválida en {nombre}.") from None


# ── Sesión y permisos ───────────────────────────────────────────────────────
def _entrada(h, minimo):
    if not c.config_completa():
        raise c.ErrorPeticion(500, "Configuración del servidor incompleta.")
    if not c.origen_valido(h):
        raise c.ErrorPeticion(403, "Origen no permitido.")
    u = c.usuario_sesion(h)
    if not u:
        raise c.ErrorPeticion(401, "Sesión expirada. Inicia sesión de nuevo.")
    if c.NIVELES.get(u["rol"], 0) < c.NIVELES[minimo]:
        raise c.ErrorPeticion(403, "No tienes permiso para esta acción.")
    return u


# ── Lecturas ────────────────────────────────────────────────────────────────
def _buscar(qs, u):
    q = re.sub(r"[^\w\s.\-]", "", (qs.get("q", [""])[0] or ""))[:60].strip()
    if len(q) < 2:
        return []
    base = [("select", COLS_BUSQUEDA), ("activo", "is.true")]

    # 1) Coincidencia exacta de código de barras (cualquier formato, sin distinguir mayúsculas): devuelve solo esa
    #    variante, para que facturación la autoseleccione. ilike trata «_» como comodín, por eso se confirma la
    #    igualdad exacta en Python.
    candidatas = _leer("inv_catalogo", base + [("codigo_barras", f"ilike.{q}"), ("limit", "5")])
    exacto = [p for p in candidatas if str(p.get("codigo_barras") or "").lower() == q.lower()]
    if exacto:
        return exacto

    # 2) Búsqueda por texto
    params = base + [("order", "nombre.asc"), ("limit", "15"),
                     ("or", f"(nombre.ilike.*{q}*,marca.ilike.*{q}*,color.ilike.*{q}*,talla.ilike.*{q}*)")]
    return _leer("inv_catalogo", params)


COLS_CODIGO = "id,nombre,marca,color,talla,cantidad,codigo_barras,activo,seccion"


def _coincidencias_codigo(codigo):
    """Variantes (activas o no) cuyo código de barras es exactamente `codigo`, sin distinguir mayúsculas.
    ilike trata «_» y «%» como comodines, por eso la igualdad se confirma en Python."""
    patron = codigo.replace("\\", "\\\\")
    candidatas = _leer("inv_catalogo", [("select", COLS_CODIGO), ("codigo_barras", f"ilike.{patron}"), ("limit", "5")])
    return [p for p in candidatas if str(p.get("codigo_barras") or "").lower() == codigo.lower()]


def _por_codigo(qs):
    """GET ?modo=codigo&q=… → variante que ya usa ese código (lista vacía si está libre). Lo usa «Nuevo producto»."""
    codigo = _texto((qs.get("q", [""])[0] or ""), "el código de barras", 32, obligatorio=False)
    return _coincidencias_codigo(codigo) if codigo else []


def _descripcion(p):
    return " - ".join(x for x in (p.get("nombre"), p.get("marca"), p.get("color"), p.get("talla")) if x)


def _filtros_lista(qs):
    """Filtros comunes de la lista y del resumen (búsqueda, sección y nivel de stock)."""
    q = re.sub(r"[^\w\s.\-]", "", (qs.get("q", [""])[0] or ""))[:60].strip()
    # activo=true: igual que _buscar; antes se listaban variantes inactivas y luego fallaban al darles entrada
    params = [("activo", "is.true")]
    if qs.get("seccion") and qs["seccion"][0]:
        params.append(("seccion_id", f"eq.{_entero(qs['seccion'][0], 'la sección', 1, 32000)}"))
    alerta = qs.get("alerta", [""])[0]
    if alerta in ("bajo", "alto"):
        params.append(("alerta", f"eq.{alerta}"))
    elif alerta == "agotado":
        params.append(("cantidad", "lte.0"))
    if len(q) >= 2:
        if q.isdigit() and len(q) >= 6:
            params.append(("codigo_barras", f"eq.{q}"))
        else:
            # codigo_barras incluido: hay códigos con letras (p. ej. X00126D163), completos o parciales
            params.append(("or", f"(codigo_barras.ilike.*{q}*,nombre.ilike.*{q}*,marca.ilike.*{q}*,"
                                 f"color.ilike.*{q}*,talla.ilike.*{q}*)"))
    return params


def _lista(qs, u):
    """Una página de la lista. Se piden limite+1 filas para saber si hay más sin hacer un count aparte."""
    limite = _entero(qs.get("limite", [""])[0] or PAGINA_LISTA, "el límite", 1, MAX_PAGINA_LISTA)
    desde = _entero(qs.get("offset", [""])[0] or 0, "el desplazamiento", 0, MAX_OFFSET_LISTA)
    cols = COLS_LISTA + (",precio_costo" if c.es_admin(u) else "")
    # «id» desempata: sin él, dos productos con el mismo nombre podían repetirse o saltarse entre páginas.
    params = [("select", cols), ("order", "nombre.asc,id.asc"),
              ("limit", str(limite + 1)), ("offset", str(desde))] + _filtros_lista(qs)
    filas = _leer("inv_catalogo", params)
    return {"filas": filas[:limite], "hay_mas": len(filas) > limite}


def _contar(params):
    """Cuenta filas con los filtros dados (Prefer: count=exact, sin traer filas)."""
    r = c._http.get(f"{c.SUPABASE_URL}/rest/v1/inv_catalogo", params=[("select", "id"), ("limit", "1")] + params,
                    headers={**c._hdr_servicio(), "Prefer": "count=exact"}, timeout=c.TIMEOUT)
    if r.status_code not in (200, 206):
        print(f"[inventario] conteo {r.status_code}: {r.text[:400]}", file=sys.stderr)
        raise c.ErrorPeticion(502, "No se pudo completar la operación.")
    try:
        return int(r.headers.get("Content-Range", "").split("/")[-1])
    except ValueError:
        return 0


def _resumen(qs, u):
    """Totales de TODO lo que cumple los filtros (no solo de la página cargada)."""
    base = _filtros_lista(qs)
    out = {
        "total": _contar(base),
        "agotados": _contar(base + [("cantidad", "lte.0")]),
        "bajos": _contar(base + [("cantidad", "gt.0"), ("alerta", "eq.bajo")]),
    }
    if c.es_admin(u):   # valor a costo: suma en bloques livianos (solo cantidad y costo)
        total, desde = 0.0, 0
        for _ in range(100):
            bloque = _leer("inv_catalogo", [("select", "cantidad,precio_costo"), ("order", "id.asc"),
                                            ("limit", "1000"), ("offset", str(desde))] + base)
            total += sum(float(f.get("cantidad") or 0) * float(f.get("precio_costo") or 0) for f in bloque)
            if len(bloque) < 1000:
                break
            desde += 1000
        out["valor_costo"] = round(total, 2)
    return out


def _kardex(qs, u):
    params = [("select", "*"), ("order", "creado_en.desc,id.desc"), ("limit", str(LIMITE_KARDEX + 1))]
    g = lambda k: (qs.get(k, [""])[0] or "").strip()  # noqa: E731
    if g("variante"):
        params.append(("variante_id", f"eq.{_entero(g('variante'), 'la variante')}"))
    if g("seccion"):
        params.append(("seccion_id", f"eq.{_entero(g('seccion'), 'la sección', 1, 32000)}"))
    if g("tipo"):
        if g("tipo") not in TIPOS:
            raise c.ErrorPeticion(400, "Tipo de movimiento inválido.")
        params.append(("tipo", f"eq.{g('tipo')}"))
    if g("usuario"):
        if not UUID_RE.match(g("usuario")):
            raise c.ErrorPeticion(400, "Usuario inválido.")
        params.append(("usuario_id", f"eq.{g('usuario')}"))
    # Fechas en hora de Venezuela (UTC-4). «hasta» es inclusivo: se usa < día siguiente 00:00
    # (antes era <= 23:59:59 y se perdían los movimientos del último segundo).
    desde = _fecha(g("desde"), "«Desde»") if g("desde") else None
    hasta = _fecha(g("hasta"), "«Hasta»") if g("hasta") else None
    if desde and hasta and desde > hasta:
        raise c.ErrorPeticion(400, "La fecha «Desde» no puede ser posterior a «Hasta».")
    if desde:
        params.append(("creado_en", f"gte.{desde.isoformat()}T00:00:00-04:00"))
    if hasta:
        params.append(("creado_en", f"lt.{(hasta + timedelta(days=1)).isoformat()}T00:00:00-04:00"))
    filas = _leer("inv_kardex", params)
    if not c.es_admin(u):          # los costos solo los ve el administrador
        for f in filas:
            f["costo_unitario"] = None
    return filas


# ── Escrituras (solo admin) ─────────────────────────────────────────────────
def _hay(v):
    return v not in (None, "")


def _precios_venta(v):
    """Precio detal (obligatorio) + escalas mayor / gran mayor (opcionales, cada precio con su cantidad «desde»).
    Lo usan «crear producto» y «llegada», para que ambas pantallas apliquen exactamente las mismas reglas."""
    if not _hay(v.get("precio_detal")):
        raise c.ErrorPeticion(400, "indica el precio detal.")
    out = {"precio_detal": _numero(v.get("precio_detal"), "el precio detal")}
    for precio, cant, etq in (("precio_mayor", "cantidad_mayor", "mayor"),
                              ("precio_gran_mayor", "cantidad_gran_mayor", "gran mayor")):
        if _hay(v.get(precio)) != _hay(v.get(cant)):
            raise c.ErrorPeticion(400, f"el precio {etq} y su cantidad mínima deben indicarse juntos.")
        if _hay(v.get(precio)):
            out[precio] = _numero(v.get(precio), f"el precio {etq}")
            out[cant] = _entero(v.get(cant), f"la cantidad {etq}", 1)
    if "cantidad_mayor" in out and "cantidad_gran_mayor" in out \
            and out["cantidad_gran_mayor"] <= out["cantidad_mayor"]:
        raise c.ErrorPeticion(400, "gran mayor debe empezar en una cantidad superior a la de mayor.")
    # Coherencia: comprar más nunca puede salir más caro (detal ≥ mayor ≥ gran mayor).
    if "precio_mayor" in out and out["precio_mayor"] > out["precio_detal"]:
        raise c.ErrorPeticion(400, "el precio mayor no puede superar al precio detal.")
    if "precio_gran_mayor" in out and out["precio_gran_mayor"] > out.get("precio_mayor", out["precio_detal"]):
        raise c.ErrorPeticion(400, "el precio gran mayor no puede superar al precio "
                                   + ("mayor." if "precio_mayor" in out else "detal."))
    return out


def _variante(v, n):
    """Valida y normaliza una variante. Solo pasan las claves conocidas y con valores ya redondeados
    (antes se validaba pero se enviaba el JSON crudo a la función SQL)."""
    if not isinstance(v, dict):
        raise c.ErrorPeticion(400, f"Variante {n}: datos inválidos.")
    try:
        out = {}
        for clave, nombre, maximo in (("color", "el color", 40), ("talla_presentacion", "la talla o presentación", 40),
                                      ("codigo_barras", "el código de barras", 32)):
            t = _texto(v.get(clave), nombre, maximo, obligatorio=False)
            if t:
                out[clave] = t
        # Precios (USD): costo y detal son obligatorios; mayor y gran mayor, opcionales (ver _precios_venta).
        if not _hay(v.get("precio_costo")):
            raise c.ErrorPeticion(400, "indica el precio de costo.")
        out["precio_costo"] = _numero(v.get("precio_costo"), "el precio de costo")
        out.update(_precios_venta(v))
        for clave, nombre in (("cantidad_inicial", "la cantidad inicial"), ("cantidad_minima", "el mínimo"),
                              ("cantidad_maxima", "el máximo")):
            if _hay(v.get(clave)):
                out[clave] = _entero(v.get(clave), nombre, 0, 1_000_000, False)
        if "cantidad_minima" in out and "cantidad_maxima" in out and out["cantidad_minima"] > out["cantidad_maxima"]:
            raise c.ErrorPeticion(400, "el mínimo no puede ser mayor que el máximo.")
        if v.get("maneja_lotes") is True:
            out["maneja_lotes"] = True
        lote = _texto(v.get("lote"), "el lote", 40, obligatorio=False)
        if lote:
            out["lote"] = lote
        if _hay(v.get("vencimiento")):
            out["vencimiento"] = _fecha(v.get("vencimiento"), "el vencimiento").isoformat()
        imgs = v.get("imagenes")
        if imgs is not None:
            if not isinstance(imgs, list) or len(imgs) > 4 or not all(isinstance(x, str) and len(x) <= 500 for x in imgs):
                raise c.ErrorPeticion(400, MENSAJES["maximo_imagenes"])
            out["imagenes"] = imgs
        return out
    except c.ErrorPeticion as e:
        raise c.ErrorPeticion(e.status, f"Variante {n}: {e.mensaje[0].lower() + e.mensaje[1:]}") from None


def _crear(d, u):
    prod, variantes = d.get("producto"), d.get("variantes")
    if not isinstance(prod, dict) or not isinstance(variantes, list) or not 1 <= len(variantes) <= 50:
        raise c.ErrorPeticion(400, "Datos del producto incompletos.")
    limpio = {
        "nombre": _texto(prod.get("nombre"), "el nombre", 120),
        "seccion_id": _entero(prod.get("seccion_id"), "la sección", 1, 32000),
        "marca": _texto(prod.get("marca"), "la marca", 60, obligatorio=False),
        "descripcion": _texto(prod.get("descripcion"), "la descripción", 1000, obligatorio=False),
    }
    limpias = [_variante(v, i) for i, v in enumerate(variantes, 1)]
    # Códigos de barras: ni repetidos entre sí ni ya registrados (evita productos duplicados). Si el servidor de
    # base de datos tuviera su propia restricción de unicidad, sigue siendo la última barrera.
    vistos = {}
    for i, v in enumerate(limpias, 1):
        cod = v.get("codigo_barras")
        if not cod:
            continue
        if cod.lower() in vistos:
            raise c.ErrorPeticion(400, f"Variante {i}: el código de barras {cod} está repetido en la variante {vistos[cod.lower()]}.")
        vistos[cod.lower()] = i
        for p in _coincidencias_codigo(cod)[:1]:
            estado = " (está desactivado)" if p.get("activo") is False else ". Para sumar unidades usa «Registrar llegada»"
            raise c.ErrorPeticion(409, f"Variante {i}: el código de barras {cod} ya existe en «{_descripcion(p)}»{estado}.")
    _rpc("inv_crear_producto", {"p_usuario": u["id"], "p_producto": limpio, "p_variantes": limpias})
    return "Producto registrado."


def _llegada(d, u):
    lineas = d.get("lineas")
    if not isinstance(lineas, list) or not 1 <= len(lineas) <= 100:
        raise c.ErrorPeticion(400, "Agrega entre 1 y 100 líneas.")
    salida = []
    for n, ln in enumerate(lineas, 1):
        if not isinstance(ln, dict):
            raise c.ErrorPeticion(400, "Línea inválida.")
        linea = {
            "variante_id": _entero(ln.get("variante_id"), "la variante"),
            "cantidad": _entero(ln.get("cantidad"), "la cantidad", 1, 100_000),
            "costo": _numero(ln.get("costo"), "el costo"),
            "lote": _texto(ln.get("lote"), "el lote", 40, obligatorio=False),
            "vencimiento": _fecha(ln["vencimiento"], "el vencimiento").isoformat() if _hay(ln.get("vencimiento")) else None,
        }
        # Precios de venta (opcional): si la línea trae alguno, se interpreta como el juego COMPLETO de precios de la
        # variante (lo que falte de mayor / gran mayor se quita). Sin ninguno, la llegada no toca los precios.
        if any(_hay(ln.get(k)) for k in CLAVES_PRECIO):
            try:
                linea.update(_precios_venta(ln))
            except c.ErrorPeticion as e:
                raise c.ErrorPeticion(e.status, f"Línea {n}: {e.mensaje[0].lower() + e.mensaje[1:]}") from None
        salida.append(linea)
    con_precios = any("precio_detal" in ln for ln in salida)
    # La función SQL con precios aplica llegada + precios en una sola transacción (sql/inventario_llegada_precios.sql).
    _rpc("inv_llegada_con_precios" if con_precios else "inv_llegada", {
        "p_usuario": u["id"],
        "p_proveedor": _entero(d.get("proveedor_id"), "el proveedor", 1, 10**9, False),
        "p_factura": _texto(d.get("numero_factura"), "el número de factura", 40, obligatorio=False),
        "p_notas": _texto(d.get("notas"), "las notas", 300, obligatorio=False),
        "p_lineas": salida,
    })
    return "Llegada registrada."


def _mover(d, u, tipo):
    variante = _entero(d.get("variante_id"), "la variante")
    cantidad = _entero(d.get("cantidad"), "la cantidad", 1, 100_000)
    motivo = _texto(d.get("motivo"), "el motivo", 300, minimo=3)
    # Quien no es admin necesita un código aprobado para ESTE producto, cantidad y sentido.
    accion = "salida" if tipo == "SALIDA_OTRO" else "ajuste"
    sentido = "entrada" if tipo == "AJUSTE_ENTRADA" else "salida"
    ticket = aut.verificar(u, d.get("autorizacion"), accion, variante, {"cantidad": cantidad, "sentido": sentido})
    if ticket:
        motivo = aut.con_aval(motivo, ticket["aprobador"])
    params = {"p_variante": variante, "p_tipo": tipo, "p_cantidad": cantidad, "p_usuario": u["id"], "p_motivo": motivo}
    # Con código, el consumo del código y el movimiento van en UNA transacción SQL: si el movimiento falla
    # (stock insuficiente, variante inactiva), el código sigue vigente.
    r = aut.rpc_autorizada(u, ticket, "inv_mover", params)
    if r.status_code not in (200, 204):
        print(f"[inventario] rpc inv_mover {r.status_code}: {r.text[:400]}", file=sys.stderr)
        if aut.es_invalida(r.text):
            raise c.ErrorPeticion(403, aut.MSG_INVALIDA)
        if r.status_code >= 500:
            raise c.ErrorPeticion(502, "No se pudo completar la operación. Inténtalo de nuevo.")
        raise c.ErrorPeticion(409 if "stock_insuficiente" in r.text else 400,
                              _traducir(r.text) or "No se pudo completar la operación.")


def _proveedor(d, u):
    """Idempotente: si ya existe (sin distinguir mayúsculas) se devuelve en lugar de fallar con un error
    de duplicado que además se traducía como «código de barras repetido»."""
    nombre = _texto(d.get("nombre"), "el nombre", 120)
    for p in _leer("inv_proveedores", [("select", "id,nombre,activo"), ("limit", "1000")]):
        if str(p.get("nombre", "")).strip().lower() == nombre.lower():
            if p.get("activo") is False:
                raise c.ErrorPeticion(409, "Ese proveedor existe pero está desactivado.")
            return "Ese proveedor ya estaba registrado.", {"proveedor_id": p["id"]}
    filas = _leer("inv_proveedores", None, insertar={
        "nombre": nombre,
        "contacto": _texto(d.get("contacto"), "el contacto", 200, obligatorio=False),
    })
    return "Proveedor registrado.", {"proveedor_id": filas[0]["id"] if filas else None}


class handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def _ok(self, **extra):
        c.responder(self, 200, {"status": "ok", **extra})

    def _recortado(self, filas, limite):
        """Se pide limite+1 filas: si sobra una, el cliente avisa de que hay más resultados."""
        return self._ok(data=filas[:limite], truncado=len(filas) > limite)

    def _fallo(self, e):
        c.responder(self, e.status, {"status": "error", "message": e.mensaje})

    def do_GET(self):
        try:
            qs = parse_qs(urlparse(self.path).query)
            modo = (qs.get("modo", ["buscar"])[0] or "buscar")
            if modo == "buscar":
                return self._ok(data=_buscar(qs, _entrada(self, "personal")))
            u = _entrada(self, "encargado")
            if modo == "lista":
                pag = _lista(qs, u)
                return self._ok(data=pag["filas"], hay_mas=pag["hay_mas"])
            if modo == "resumen":
                return self._ok(data=_resumen(qs, u))
            if modo == "kardex":
                return self._recortado(_kardex(qs, u), LIMITE_KARDEX)
            if modo == "codigo":
                return self._ok(data=_por_codigo(qs))
            if modo == "secciones":
                return self._ok(data=_leer("inv_secciones", [("select", "id,nombre"), ("activo", "is.true"), ("order", "id")]))
            if modo == "proveedores":
                return self._ok(data=_leer("inv_proveedores", [("select", "id,nombre,contacto"), ("activo", "is.true"), ("order", "nombre")]))
            raise c.ErrorPeticion(400, "Modo no válido.")
        except c.ErrorPeticion as e:
            self._fallo(e)
        except (requests.RequestException, RuntimeError) as e:
            print(f"[inventario] GET {e}", file=sys.stderr)
            c.responder(self, 503, {"status": "error", "message": "Servicio no disponible. Inténtalo de nuevo."})
        except Exception as e:  # noqa: BLE001 - nunca dejar escapar un 500 sin JSON
            print(f"[inventario] GET inesperado {type(e).__name__}: {e}", file=sys.stderr)
            c.responder(self, 500, {"status": "error", "message": "Error interno. Inténtalo de nuevo."})

    def do_POST(self):
        try:
            u = _entrada(self, "personal")   # el permiso real se decide por acción, justo debajo
            d = c.leer_json(self, MAX_BODY)
            accion, extra = d.get("accion"), {}
            if accion not in ("salida", "ajuste") and not c.es_admin(u):
                raise c.ErrorPeticion(403, "No tienes permiso para esta acción.")
            if accion == "crear":
                msg = _crear(d, u)
            elif accion == "llegada":
                msg = _llegada(d, u)
            elif accion == "salida":
                _mover(d, u, "SALIDA_OTRO")
                msg = "Salida registrada."
            elif accion == "ajuste":
                sentido = d.get("sentido")
                if sentido not in ("entrada", "salida"):
                    raise c.ErrorPeticion(400, "Indica si el ajuste es de entrada o de salida.")
                _mover(d, u, "AJUSTE_ENTRADA" if sentido == "entrada" else "AJUSTE_SALIDA")
                msg = "Ajuste registrado."
            elif accion == "proveedor":
                msg, extra = _proveedor(d, u)
            else:
                raise c.ErrorPeticion(400, "Acción no válida.")
            self._ok(message=msg, **extra)
        except c.ErrorPeticion as e:
            self._fallo(e)
        except (requests.RequestException, RuntimeError) as e:
            print(f"[inventario] POST {e}", file=sys.stderr)
            c.responder(self, 503, {"status": "error", "message": "Servicio no disponible. Inténtalo de nuevo."})
        except Exception as e:  # noqa: BLE001
            print(f"[inventario] POST inesperado {type(e).__name__}: {e}", file=sys.stderr)
            c.responder(self, 500, {"status": "error", "message": "Error interno. Inténtalo de nuevo."})
