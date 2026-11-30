/**
 * Helpers de paginación (y orden por columna) para controllers Prisma.
 *
 * Convención:
 *   GET /recurso?page=1&pageSize=25  → paginado
 *   GET /recurso                      → sin paginar (compat hacia atrás)
 *   …&sort=<campo>&dir=asc|desc       → ordenado por esa columna
 *
 * Respuesta paginada:
 *   { data, total, page, pageSize, totalPages }
 * Respuesta no paginada:
 *   { data }
 *
 * ORDEN POR COLUMNA
 * Las tablas del frontend se ordenan pulsando la cabecera. En los listados
 * paginados el orden TIENE que resolverse aquí: ordenar en el navegador solo
 * reordenaría los 25 registros de la página visible y el mayor monto (o la
 * fecha más antigua) podría estar en otra página.
 *
 * Cada controller declara qué columnas admite con un mapa `ordenes`; un `sort`
 * que no esté en el mapa se ignora y se usa el orden por defecto del listado
 * (nunca se pasa texto del cliente a Prisma). Ver `paginar` y `paginarArray`.
 */

const { compararValores, ordenarFilas } = require('./ordenValores');

const DEFAULT_PAGE_SIZE = 25;
const MAX_PAGE_SIZE = 200;

function leerParams(query) {
  const rawPage = query?.page;
  if (rawPage === undefined || rawPage === null || rawPage === '') {
    return { paginar: false };
  }
  const page = Math.max(1, parseInt(rawPage, 10) || 1);
  const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, parseInt(query.pageSize, 10) || DEFAULT_PAGE_SIZE));
  return { paginar: true, page, pageSize, skip: (page - 1) * pageSize, take: pageSize };
}

/**
 * Lee `sort` y `dir` de la query. Devuelve null si no hay orden o si el campo
 * no está en la lista blanca `ordenes`.
 */
function leerOrden(query, ordenes) {
  const campo = typeof query?.sort === 'string' ? query.sort.trim() : '';
  if (!campo || !ordenes || !Object.prototype.hasOwnProperty.call(ordenes, campo)) return null;
  const dir = String(query.dir || '').toLowerCase() === 'desc' ? 'desc' : 'asc';
  return { campo, dir, def: ordenes[campo] };
}

/**
 * Para columnas opcionales: deja los vacíos al final en ambos sentidos, igual
 * que el orden en memoria. Uso: `fecha_fin: dir => ({ fecha_fin: nulosAlFinal(dir) })`.
 * Solo vale para campos escalares opcionales (Prisma rechaza `nulls` en los
 * obligatorios).
 */
const nulosAlFinal = (dir) => ({ sort: dir, nulls: 'last' });

const comoLista = (v) => (v === undefined || v === null ? [] : Array.isArray(v) ? v : [v]);

/**
 * orderBy final: la columna elegida primero y, como desempate, el orden por
 * defecto del listado más el id (sin un desempate único, los registros con el
 * mismo valor podrían repetirse o saltarse entre páginas).
 */
function orderByConDesempate(principal, porDefecto, dir) {
  const primeros = comoLista(principal);
  const clavesPrincipales = new Set(primeros.flatMap(o => Object.keys(o)));
  const resto = comoLista(porDefecto).filter(o => !Object.keys(o).some(k => clavesPrincipales.has(k)));
  const lista = [...primeros, ...resto];
  if (!lista.some(o => Object.prototype.hasOwnProperty.call(o, 'id'))) lista.push({ id: dir });
  return lista;
}

function sobre(data, total, p) {
  return {
    data,
    total,
    page: p.page,
    pageSize: p.pageSize,
    totalPages: Math.max(1, Math.ceil(total / p.pageSize))
  };
}

/**
 * Ejecuta una consulta findMany + count y devuelve la respuesta paginada
 * lista para JSON.
 *
 * @param {object} model       Modelo Prisma (ej. prisma.tbl_servicios_proyectos)
 * @param {object} args        Args para findMany (where, include, orderBy, etc.)
 * @param {object} reqQuery    req.query
 * @param {object} [opts]
 * @param {object} [opts.ordenes]  Columnas ordenables: { campo: definición }.
 *   La definición puede ser:
 *   - Función `dir => orderBy` de Prisma (lo normal: campo propio, relación
 *     muchos-a-uno o `_count`). Ej.:
 *       codigo:  dir => ({ codigo: dir }),
 *       cliente: dir => ({ cliente: { nombre: dir } }),
 *       fin:     dir => ({ contrato_fin: nulosAlFinal(dir) })
 *   - Objeto `{ select, preparar?, valor }` para columnas que no existen en la
 *     base tal cual (estados derivados, nombres que viven en otra tabla sin
 *     relación…). Se leen solo los campos de `select` de TODAS las filas que
 *     cumplen el filtro, se ordenan en memoria con `valor(fila, ctx)` y luego
 *     se trae completa solo la página pedida. `preparar(filas)` (opcional,
 *     async) devuelve el `ctx` (p. ej. un Map de usuarios).
 * @returns {Promise<object>}  { data, total?, page?, pageSize?, totalPages? }
 */
async function paginar(model, args, reqQuery, opts = {}) {
  const p = leerParams(reqQuery);
  const orden = leerOrden(reqQuery, opts.ordenes);

  // ---- Orden en memoria (columna derivada) ----
  if (orden && typeof orden.def === 'object') {
    const { select = {}, preparar, valor } = orden.def;
    const ligeras = await model.findMany({
      where: args.where,
      orderBy: args.orderBy,
      select: { ...select, id: true }
    });
    const ctx = preparar ? await preparar(ligeras) : undefined;
    const ids = ordenarFilas(ligeras, f => valor(f, ctx), orden.dir).map(f => f.id);
    const idsPagina = p.paginar ? ids.slice(p.skip, p.skip + p.take) : ids;
    const { skip: _s, take: _t, orderBy: _o, ...resto } = args;
    const filas = idsPagina.length
      ? await model.findMany({ ...resto, where: { id: { in: idsPagina } } })
      : [];
    const posicion = new Map(idsPagina.map((id, i) => [id, i]));
    filas.sort((a, b) => posicion.get(a.id) - posicion.get(b.id));
    return p.paginar ? sobre(filas, ids.length, p) : { data: filas };
  }

  // ---- Orden en la base ----
  const argsFinales = orden
    ? { ...args, orderBy: orderByConDesempate(orden.def(orden.dir), args.orderBy, orden.dir) }
    : args;

  if (!p.paginar) {
    const data = await model.findMany(argsFinales);
    return { data };
  }
  const [total, data] = await Promise.all([
    model.count({ where: args.where }),
    model.findMany({ ...argsFinales, skip: p.skip, take: p.take })
  ]);
  return sobre(data, total, p);
}

/**
 * Pagina un array ya cargado en memoria (cuando el filtrado/transformación
 * requiere haber traído todo, por ejemplo cuando hay cálculos post-fetch).
 *
 * @param {object} [opts.ordenes]  Columnas ordenables: { campo: fila => valor }.
 *   El orden se aplica antes de cortar la página.
 */
function paginarArray(arr, reqQuery, opts = {}) {
  const orden = leerOrden(reqQuery, opts.ordenes);
  const lista = orden && typeof orden.def === 'function'
    ? ordenarFilas(arr, orden.def, orden.dir)
    : arr;
  const p = leerParams(reqQuery);
  if (!p.paginar) return { data: lista };
  return sobre(lista.slice(p.skip, p.skip + p.take), lista.length, p);
}

module.exports = {
  paginar, paginarArray, leerParams, leerOrden, nulosAlFinal,
  compararValores, ordenarFilas,
  DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE
};
