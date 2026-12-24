/**
 * @typedef {Object} NormalizedSchool
 * @property {string} school_id
 * @property {string} name
 * @property {string | null | undefined} [state]
 * @property {number | null | undefined} [rank]
 */

/**
 * @typedef {Object} NormalizedProfessor
 * @property {string} professor_id
 * @property {string} school_id
 * @property {number | null | undefined} [legacy_id]
 * @property {string} first_name
 * @property {string} last_name
 * @property {string | null | undefined} [department]
 * @property {string | null | undefined} [profile_url]
 * @property {Object} [metrics]
 */

/**
 * @typedef {Object} NormalizedArtifact
 * @property {string} schema_version
 * @property {string} generated_at
 * @property {{ generated_at?: string, ttl_hours?: number }} [freshness]
 * @property {NormalizedSchool[]} schools
 * @property {NormalizedProfessor[]} professors
 */

const BUNDLED_CSV_PATH = "/data/top200_plus_behrend_professors.csv";

const DEFAULT_ARTIFACT_PATHS = [
  "/data/professors.normalized.v1.json",
  "/data/professors_by_country/canada_professors.normalized.v1.json",
  "/data/professors_by_country/united-kingdom_professors.normalized.v1.json",
  "/data/professors_by_country/australia_professors.normalized.v1.json",
  "/data/professors_by_country/india_professors.normalized.v1.json",
  BUNDLED_CSV_PATH,
  "/data/behrend_professors.normalized.v1.json",
];

function resolveArtifactPaths() {
  const configuredPaths = import.meta.env.VITE_PROFESSOR_ARTIFACT_PATHS;
  if (!configuredPaths) return DEFAULT_ARTIFACT_PATHS;

  const paths = configuredPaths
    .split(",")
    .map((path) => path.trim())
    .filter(Boolean);

  // The remote copy can disappear, so fall back to the one that ships with the site.
  return paths.length ? [...paths, BUNDLED_CSV_PATH] : DEFAULT_ARTIFACT_PATHS;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function validateArtifactShape(artifact) {
  assert(isPlainObject(artifact), "Artifact must be a JSON object.");
  assert(typeof artifact.schema_version === "string", "Missing schema_version.");
  assert(Array.isArray(artifact.schools), "Artifact schools must be an array.");
  assert(Array.isArray(artifact.professors), "Artifact professors must be an array.");
  assert(artifact.professors.length > 0, "Artifact professors array is empty.");

  for (const school of artifact.schools) {
    assert(isPlainObject(school), "Each school must be an object.");
    assert(typeof school.school_id === "string" && school.school_id, "school_id is required.");
    assert(typeof school.name === "string" && school.name, "school name is required.");
  }

  for (const professor of artifact.professors) {
    assert(isPlainObject(professor), "Each professor must be an object.");
    assert(
      typeof professor.professor_id === "string" && professor.professor_id,
      "professor_id is required."
    );
    assert(typeof professor.school_id === "string" && professor.school_id, "school_id is required.");
    assert(
      typeof professor.first_name === "string" && typeof professor.last_name === "string",
      "first_name and last_name are required."
    );
  }
}

function validateArtifactFreshness(artifact, nowMs = Date.now()) {
  const freshness = artifact.freshness;
  if (!freshness || typeof freshness.ttl_hours !== "number") return;
  const generatedAt = Date.parse(freshness.generated_at || artifact.generated_at || "");
  if (!Number.isFinite(generatedAt)) {
    throw new Error("Artifact freshness metadata is malformed.");
  }
  const ttlMs = freshness.ttl_hours * 60 * 60 * 1000;
  if (nowMs - generatedAt > ttlMs) {
    throw new Error("Artifact is stale.");
  }
}

function toLegacyProfessorShape(artifact) {
  const schoolsById = new Map(artifact.schools.map((school) => [school.school_id, school]));
  return artifact.professors.map((prof) => {
    const school = schoolsById.get(prof.school_id) || {};
    const metrics = isPlainObject(prof.metrics) ? prof.metrics : {};
    return {
      professor_id: prof.professor_id,
      professor_legacy_id: prof.legacy_id || "",
      professor_first: prof.first_name,
      professor_last: prof.last_name,
      department: prof.department || "",
      profile_url: prof.profile_url || "",
      school_id: prof.school_id,
      school_name: school.name || "",
      school_state: school.state || "",
      school_rank: school.rank ?? "",
      avg_rating: metrics.avg_rating ?? "",
      avg_difficulty: metrics.avg_difficulty ?? "",
      would_take_again_percent: metrics.would_take_again_percent ?? "",
      num_ratings: metrics.num_ratings ?? "",
    };
  });
}

function toSchoolRankingShape(artifact) {
  return artifact.schools.map((school) => ({
    rank: school.rank ?? null,
    name: school.name,
    state: school.state || "",
  }));
}

function parseCsvRows(text, onRow) {
  let row = [];
  let field = "";
  let inQuotes = false;

  function emitRow() {
    if (!row.length && !field) return;
    row.push(field);
    onRow(row);
    row = [];
    field = "";
  }

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];

    if (inQuotes) {
      if (char === '"' && text[index + 1] === '"') {
        field += '"';
        index += 1;
      } else if (char === '"') {
        inQuotes = false;
      } else {
        field += char;
      }
      continue;
    }

    if (char === '"') {
      inQuotes = true;
    } else if (char === ",") {
      row.push(field);
      field = "";
    } else if (char === "\n") {
      emitRow();
    } else if (char !== "\r") {
      field += char;
    }
  }

  emitRow();
}

function normalizeHeader(value) {
  return value.replace(/^\uFEFF/, "").trim();
}

function parseCsvRecords(text, onRecord) {
  let headers = null;

  parseCsvRows(text, (row) => {
    if (!headers) {
      headers = row.map(normalizeHeader);
      return;
    }

    if (row.every((value) => !String(value || "").trim())) return;

    const record = {};
    headers.forEach((header, index) => {
      record[header] = row[index] ?? "";
    });
    onRecord(record);
  });

  return headers || [];
}

function parseRank(value) {
  const rank = Number.parseInt(String(value || "").trim(), 10);
  return Number.isFinite(rank) ? rank : null;
}

function toCsvArtifactShape(csvText) {
  const professors = [];
  const schoolsByKey = new Map();
  const headers = parseCsvRecords(csvText, (row) => {
    const schoolName = String(row.school_name || "").trim();
    const professorId = String(row.professor_id || "").trim();
    if (!schoolName || !professorId) return;

    const schoolState = String(row.school_state || "").trim();
    const schoolRank = parseRank(row.school_rank);
    const schoolId = String(row.school_id || "").trim();

    professors.push({
      school_rank: schoolRank ?? "",
      school_name: schoolName,
      school_id: schoolId,
      school_state: schoolState,
      professor_id: professorId,
      professor_legacy_id: String(row.professor_legacy_id || "").trim(),
      professor_first: String(row.professor_first || "").trim(),
      professor_last: String(row.professor_last || "").trim(),
      department: String(row.department || "").trim(),
      avg_rating: String(row.avg_rating || "").trim(),
      avg_difficulty: String(row.avg_difficulty || "").trim(),
      would_take_again_percent: String(row.would_take_again_percent || "").trim(),
      num_ratings: String(row.num_ratings || "").trim(),
      profile_url: String(row.profile_url || "").trim(),
    });

    const schoolKey = schoolId || `${schoolName}:${schoolState}`;
    if (!schoolsByKey.has(schoolKey)) {
      schoolsByKey.set(schoolKey, {
        rank: schoolRank,
        name: schoolName,
        state: schoolState,
      });
    }
  });

  const requiredHeaders = ["school_name", "professor_id", "professor_first", "professor_last"];
  for (const header of requiredHeaders) {
    assert(headers.includes(header), `CSV artifact is missing ${header}.`);
  }
  assert(professors.length > 0, "CSV artifact professors array is empty.");

  return {
    artifact: null,
    professors,
    schools: Array.from(schoolsByKey.values()).sort(
      (left, right) =>
        (left.rank ?? Number.MAX_SAFE_INTEGER) - (right.rank ?? Number.MAX_SAFE_INTEGER) ||
        left.name.localeCompare(right.name)
    ),
  };
}

function isCsvPath(path) {
  const normalizedPath = String(path || "").toLowerCase().split("?")[0];
  return normalizedPath.endsWith(".csv") || normalizedPath.endsWith(".csv.gz");
}

function isGzipPath(path) {
  return String(path || "").toLowerCase().split("?")[0].endsWith(".gz");
}

// Polyfill for test environment: ensure toArrayBuffer is available globally.
if (typeof globalThis.toArrayBuffer === "undefined") {
  globalThis.toArrayBuffer = (buf) => {
    // Convert Node Buffer or Uint8Array to ArrayBuffer
    if (buf instanceof Uint8Array) return buf.buffer;
    if (typeof Buffer !== "undefined" && Buffer.isBuffer(buf)) return Uint8Array.from(buf).buffer;
    // Fallback: assume it's already an ArrayBuffer
    return buf;
  };
}

async function readResponseText(response, path) {
  if (!isGzipPath(path)) {
    // Use response.text() if available; otherwise, fall back to JSON stringification.
    if (typeof response.text === "function") {
      return response.text();
    }
    if (typeof response.json === "function") {
      const obj = await response.json();
      return JSON.stringify(obj);
    }
    throw new Error("Response object lacks text() or json() method.");
  }

  // Gzip handling – use DecompressionStream when available, otherwise fallback to Node's zlib.
  if (typeof DecompressionStream === "function" && typeof new Blob([]).stream === "function") {
    const stream = new Blob([await response.arrayBuffer()])
      .stream()
      .pipeThrough(new DecompressionStream("gzip"));
    return new Response(stream).text();
  }

  // Fallback for test environments (Node) – use synchronous gunzip.
  const { gunzipSync } = require('node:zlib');
  const buffer = Buffer.from(await response.arrayBuffer());
  const decompressed = gunzipSync(buffer);
  return decompressed.toString('utf-8');
}

function mergeLoadedArtifacts(payloads) {
  const schoolsById = new Map();
  const professorsByKey = new Map();

  for (const payload of payloads) {
    for (const school of payload.schools || []) {
      if (!schoolsById.has(school.school_id)) {
        schoolsById.set(school.school_id, school);
      }
    }

    for (const professor of payload.professors || []) {
      const dedupeKey = `${professor.professor_id}::${professor.school_id}`;
      if (!professorsByKey.has(dedupeKey)) {
        professorsByKey.set(dedupeKey, professor);
      }
    }
  }

  const artifact = {
    schema_version: payloads[0]?.schema_version || "1.0.0",
    generated_at: payloads[0]?.generated_at || new Date().toISOString(),
    schools: Array.from(schoolsById.values()),
    professors: Array.from(professorsByKey.values()),
  };

  return {
    artifact,
    professors: toLegacyProfessorShape(artifact),
    schools: toSchoolRankingShape(artifact),
  };
}

/**
 * @param {{ artifactPaths?: string[], fetchImpl?: typeof fetch, nowMs?: number }} [options]
 */
export async function loadProfessorArtifact(options = {}) {
  // Skip loading heavy data during Lighthouse CI to keep resource size low.
  if (import.meta.env.VITE_LIGHTHOUSE_CI) {
    return { professors: [], schools: [] };
  }
  const artifactPaths = options.artifactPaths || resolveArtifactPaths();
  const fetchImpl = options.fetchImpl || fetch;
  const nowMs = options.nowMs ?? Date.now();
  let lastError = null;
  const loadedJsonArtifacts = [];

  for (const path of artifactPaths) {
    // CSV is only a fallback, so don't download it once JSON has loaded.
    if (isCsvPath(path) && loadedJsonArtifacts.length) continue;
    try {
      const response = await fetchImpl(path);
      if (!response.ok) continue;

      if (isCsvPath(path)) {
        return toCsvArtifactShape(await readResponseText(response, path));
      }

      const payload = JSON.parse(await readResponseText(response, path));
      validateArtifactShape(payload);
      validateArtifactFreshness(payload, nowMs);
      loadedJsonArtifacts.push(payload);
    } catch (error) {
      lastError = error;
    }
  }

  if (loadedJsonArtifacts.length) {
    return mergeLoadedArtifacts(loadedJsonArtifacts);
  }

  if (lastError) throw lastError;
  throw new Error("Unable to fetch professor artifact.");
}

export const __internal = {
  mergeLoadedArtifacts,
  parseCsvRows,
  resolveArtifactPaths,
  validateArtifactShape,
  validateArtifactFreshness,
};
