const officialBase = "https://energia.serviciosmin.gob.es/ServiciosRestCarburantes/PreciosCarburantes";

async function getJson(url, timeout) {
  const response = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(timeout) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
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

export function loadPricesData(query) {
  const municipalityId = query.get("municipalityId");
  const provinceId = query.get("provinceId");
  return withOfficialFallback(`/api/prices?${query}`,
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
}
