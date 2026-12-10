const officialBase = "https://energia.serviciosmin.gob.es/ServiciosRestCarburantes/PreciosCarburantes";

async function getJson(url, timeout, signal) {
  const deadline = AbortSignal.timeout(timeout);
  const response = await fetch(url, {
    cache: "no-store",
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

const historyDays = new Map();
const madridDate = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/Madrid", year: "numeric", month: "2-digit", day: "2-digit"
});

async function getHistoryRows(date, municipalityId, productId, signal) {
  const [year, month, day] = date.split("-");
  const path = `EstacionesTerrestresHist/FiltroMunicipioProducto/${day}-${month}-${year}/${municipalityId}/${productId}`;
  if (historyDays.has(path)) return historyDays.get(path);
  const { ListaEESSPrecio: rows } = await getJson(`${officialBase}/${path}`, 10000, signal);
  if (!Array.isArray(rows)) throw new Error("Respuesta oficial no valida.");
  if (historyDays.size >= 400) historyDays.delete(historyDays.keys().next().value);
  historyDays.set(path, rows);
  return rows;
}

export async function loadHistoryData(query, signal) {
  try {
    return await getJson(`/api/history?${query}`, 12000, signal);
  } catch {
    signal.throwIfAborted();
  }

  const stationId = query.get("stationId");
  const municipalityId = query.get("municipalityId");
  const productId = query.get("productId");
  const days = Number(query.get("days"));
  if (!/^\d+$/.test(stationId) || !/^\d+$/.test(municipalityId) ||
      !["1", "4"].includes(productId) || !Number.isInteger(days) || days < 7 || days > 365) {
    throw new Error("Consulta de historico no valida.");
  }

  const today = Date.parse(`${madridDate.format(new Date())}T00:00:00Z`);
  const pointsByDay = Array(days);
  let next = 0;
  let failures = 0;
  await Promise.all(Array.from({ length: Math.min(6, days) }, async () => {
    while (next < days) {
      signal.throwIfAborted();
      const index = next++;
      const date = new Date(today - index * 86400000).toISOString().slice(0, 10);
      const [year, month, day] = date.split("-");
      try {
        if (index === 0) {
          const currentPath = `EstacionesTerrestres/FiltroMunicipioProducto/${municipalityId}/${productId}`;
          const current = await getJson(`${officialBase}/${currentPath}`, 10000, signal);
          const row = current.ListaEESSPrecio.find((item) => String(item.IDEESS) === stationId);
          const price = numberOrNull(row?.PrecioProducto);
          if (price !== null && current.Fecha?.startsWith(`${day}/${month}/${year}`)) {
            pointsByDay[index] = { date, label: `${day}/${month}`, price };
          }
          continue;
        }
        const rows = await getHistoryRows(date, municipalityId, productId, signal);
        const row = rows.find((item) => String(item.IDEESS) === stationId);
        const price = numberOrNull(row?.PrecioProducto);
        if (price !== null) pointsByDay[index] = { date, label: `${day}/${month}`, price };
      } catch {
        signal.throwIfAborted();
        failures++;
      }
    }
  }));
  const points = pointsByDay.filter(Boolean).reverse();
  if (!points.length && failures) throw new Error("No se pudo cargar el hist\u00f3rico.");
  return {
    points,
    partial: failures > 0,
    stats: {
      latestPrice: points.at(-1)?.price ?? null,
      minPrice: points.length ? Math.min(...points.map((point) => point.price)) : null
    }
  };
}

async function withOfficialFallback(path, officialPath, transform, message) {
  try {
    return await getJson(path, 8000);
  } catch {
    try {
      return transform(await getJson(`${officialBase}/${officialPath}`, 15000));
    } catch {
      throw new Error(message);
    }
  }
}

export function loadProvincesData() {
  return withOfficialFallback("/api/filters", "Listados/Provincias/", (rows) =>
    rows.map((row) => ({ id: row.IDPovincia, name: row.Provincia }))
      .sort((a, b) => a.name.localeCompare(b.name, "es")),
  "No se pudieron cargar las provincias.");
}

export function loadMunicipalitiesData(provinceId) {
  const id = encodeURIComponent(provinceId);
  return withOfficialFallback(`/api/filters/municipalities?provinceId=${id}`,
    `Listados/MunicipiosPorProvincia/${id}`, (rows) =>
      rows.map((row) => ({ id: row.IDMunicipio, name: row.Municipio }))
        .sort((a, b) => a.name.localeCompare(b.name, "es")),
    "No se pudieron cargar los municipios.");
}

function numberOrNull(value) {
  const input = String(value ?? "").trim().replace(",", ".");
  const number = Number(input);
  return input && Number.isFinite(number) ? number : null;
}

export async function loadPricesData(query) {
  const municipalityId = query.get("municipalityId");
  const provinceId = query.get("provinceId");
  const data = await withOfficialFallback(`/api/prices?${query}`,
    `EstacionesTerrestres/FiltroMunicipio/${encodeURIComponent(municipalityId)}`, (data) => {
      const rows = data.ListaEESSPrecio.filter((row) =>
        row.IDProvincia === provinceId && row.IDMunicipio === municipalityId &&
        row["Tipo Venta"]?.trim().toUpperCase() === "P");
      const fuels = [
        ["Precio Gasolina 95 E5", "Gasolina 95 E5", "1"],
        ["Precio Gasoleo A", "Gas\u00f3leo A Habitual", "4"]
      ];
      const results = fuels.map(([id, name, productId]) => {
        const stations = rows.flatMap((row) => {
          const price = numberOrNull(row[id]);
          if (price === null) return [];
          const address = row["Direcci\u00f3n"] || "";
          return [{
            id: row.IDEESS, name: row["R\u00f3tulo"] || address, address,
            locality: row.Localidad, municipalityId, provinceId, price,
            latitude: numberOrNull(row.Latitud),
            longitude: numberOrNull(row["Longitud (WGS84)"]),
            priceChange: null
          }];
        }).sort((a, b) => a.price - b.price || a.name.localeCompare(b.name, "es"));
        const averagePrice = stations.length
          ? stations.reduce((sum, station) => sum + station.price, 0) / stations.length
          : null;
        return { id, name, productId, averagePrice, stations };
      });
      return {
        sourceTimestampFormatted: data.Fecha?.replace(/:\d{2}$/, ""),
        results,
        summary: results.map(({ id, name, productId, averagePrice }) => ({
          id, name, productId, averagePrice
        }))
      };
    }, "No se pudieron cargar los precios.");

  const sourceDate = data.sourceTimestampFormatted?.slice(0, 10);
  const today = madridDate.format(new Date());
  if (sourceDate !== today.split("-").reverse().join("/")) return data;

  const yesterday = new Date(Date.parse(`${today}T00:00:00Z`) - 86400000)
    .toISOString().slice(0, 10);
  const results = await Promise.all(data.results.map(async (result) => {
    if (!result.stations.some((station) => station.priceChange == null)) return result;
    try {
      const rows = await getHistoryRows(yesterday, encodeURIComponent(municipalityId), result.productId);
      const prices = new Map(rows.map((row) => [String(row.IDEESS), numberOrNull(row.PrecioProducto)]));
      const stations = result.stations.map((station) => {
        const yesterdayPrice = prices.get(String(station.id));
        if (station.priceChange != null || yesterdayPrice == null) return station;
        const priceChange = Number((station.price - yesterdayPrice).toFixed(3));
        return { ...station, yesterdayPrice, priceChange };
      });
      return { ...result, stations };
    } catch {
      return result;
    }
  }));
  return { ...data, results };
}
