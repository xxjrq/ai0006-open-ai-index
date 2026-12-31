#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), "utf8"));
const writeJson = (rel, data) =>
  fs.writeFileSync(path.join(ROOT, rel), `${JSON.stringify(data, null, 2)}\n`, "utf8");

async function safeFetchJson(url) {
  const res = await fetch(url, {
    headers: { "User-Agent": "ai0006-open-ai-index-sync/1.0 (+https://ai0006.com)" },
    signal: AbortSignal.timeout(25000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.json();
}

function fmtCtx(tokens) {
  if (!Number.isFinite(tokens) || tokens <= 0) return "N/A";
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return Number.isInteger(m) || m === 1.048576 ? `${Math.round(m)}M` : `${m.toFixed(1)}M`;
  }
  return `${Math.round(tokens / 1000)}K`;
}

function truncateDesc(text, max = 140) {
  const clean = String(text || "").replace(/\s+/g, " ").replace(/\|/g, "/").trim();
  if (!clean) return "N/A";
  return clean.length > max ? `${clean.slice(0, max - 3).trim()}...` : clean;
}

async function main() {
  const prevMeta = readJson("data/meta.json");
  const prevFree = readJson("data/free-models.json");
  const nowIso = new Date().toISOString();
  const today = nowIso.slice(0, 10);

  let health = null;
  let changelog = null;
  let openrouter = null;
  const sources = [];

  try {
    health = await safeFetchJson("https://ai0006.com/api/health");
    sources.push({
      source: "ai0006-health",
      status: health?.ok ? "ok" : "warn",
      count: health?.counts?.modelsTotal ?? null,
    });
  } catch (err) {
    sources.push({ source: "ai0006-health", status: "warn", error: err.message });
  }

  try {
    changelog = await safeFetchJson("https://ai0006.com/free-llm-api/changelog.json");
    sources.push({
      source: "ai0006-free-changelog",
      status: "ok",
      count: changelog?.counts?.activeEndpoints ?? changelog?.endpoints?.length ?? 0,
    });
  } catch (err) {
    sources.push({ source: "ai0006-free-changelog", status: "warn", error: err.message });
  }

  try {
    openrouter = await safeFetchJson("https://openrouter.ai/api/v1/models");
    sources.push({
      source: "openrouter-models",
      status: "ok",
      count: Array.isArray(openrouter?.data) ? openrouter.data.length : 0,
    });
  } catch (err) {
    sources.push({ source: "openrouter-models", status: "warn", error: err.message });
  }

  const orMap = new Map(
    (Array.isArray(openrouter?.data) ? openrouter.data : []).map((m) => [m.id, m])
  );
  const orFreeIds = (Array.isArray(openrouter?.data) ? openrouter.data : [])
    .filter((m) => Number(m.pricing?.prompt) === 0 && Number(m.pricing?.completion) === 0)
    .map((m) => m.id)
    .sort();

  const effectiveUpdatedAt = health?.updatedAt || changelog?.updatedAt || prevMeta.updatedAt || today;
  const newCounts = {
    ...prevMeta.counts,
    ...(health?.counts
      ? {
          modelsTotal: health.counts.modelsTotal ?? prevMeta.counts.modelsTotal,
          modelsIndexable: health.counts.modelsIndexable ?? prevMeta.counts.modelsIndexable,
          freeModelsLive: health.counts.freeModelsLive ?? prevMeta.counts.freeModelsLive,
          mcpServers: health.counts.mcpServers ?? prevMeta.counts.mcpServers,
          githubMcpTrending: health.counts.githubMcpTrending ?? prevMeta.counts.githubMcpTrending,
          comparisons: health.counts.comparisons ?? prevMeta.counts.comparisons,
          alternatives: health.counts.alternatives ?? prevMeta.counts.alternatives,
          useCases: health.counts.useCases ?? prevMeta.counts.useCases,
          codingRules: health.counts.codingRules ?? prevMeta.counts.codingRules,
          prompts: health.counts.prompts ?? prevMeta.counts.prompts,
          glossary: health.counts.glossary ?? prevMeta.counts.glossary,
          projects: health.counts.projects ?? prevMeta.counts.projects,
        }
      : {}),
  };

  let nextFreeModels = prevFree.models || [];
  if (Array.isArray(changelog?.endpoints) && changelog.endpoints.length > 0) {
    const prevById = new Map(nextFreeModels.map((m) => [m.id, m]));
    nextFreeModels = changelog.endpoints.map((ep) => {
      const orEntry = orMap.get(ep.id);
      const oldEntry = prevById.get(ep.id);
      return {
        id: ep.id,
        slug: ep.slug,
        ai0006ModelUrl: oldEntry?.ai0006ModelUrl || `https://ai0006.com/models/${ep.slug}`,
        name: ep.name,
        provider: ep.provider,
        contextLength: ep.contextLength ?? orEntry?.context_length ?? oldEntry?.contextLength ?? null,
        modality: ep.modality || oldEntry?.modality || "text->text",
        openWeights: Boolean(ep.openWeights),
        description: truncateDesc(orEntry?.description || oldEntry?.description || "", 220),
      };
    });
    newCounts.freeModelsLive = nextFreeModels.length;
  }

  const prevFreeIds = (prevFree.models || []).map((m) => m.id).sort();
  const countsChanged = JSON.stringify(prevMeta.counts) !== JSON.stringify(newCounts);
  const freeChanged =
    JSON.stringify(prevFreeIds) !== JSON.stringify(nextFreeModels.map((m) => m.id).sort()) ||
    JSON.stringify(prevFreeIds) !== JSON.stringify(orFreeIds.length ? orFreeIds : prevFreeIds);
  const dateChanged = effectiveUpdatedAt !== prevMeta.updatedAt;

  if (!countsChanged && !freeChanged && !dateChanged) {
    console.log("No upstream dataset or date changes detected; skipping file mutations.");
    return;
  }

  const syncedAt = health?.updatedAt === prevMeta.updatedAt ? prevMeta.syncedAt : nowIso;

  // Update data/meta.json
  writeJson("data/meta.json", {
    ...prevMeta,
    updatedAt: effectiveUpdatedAt,
    syncedAt,
    sources: [
      ...sources,
      ...prevMeta.sources.filter(
        (s) => !["ai0006-health", "ai0006-free-changelog", "openrouter-models"].includes(s.source)
      ),
    ],
    counts: newCounts,
  });

  // Update data/free-models.json
  writeJson("data/free-models.json", {
    ...prevFree,
    updatedAt: effectiveUpdatedAt,
    syncedAt,
    count: nextFreeModels.length,
    models: nextFreeModels,
  });

  // Update Shields.io endpoint badges
  writeJson("badges/last-sync.json", {
    schemaVersion: 1,
    label: "last synced",
    message: effectiveUpdatedAt,
    color: "2563eb",
  });
  writeJson("badges/models-tracked.json", {
    schemaVersion: 1,
    label: "ai0006 models",
    message: `${newCounts.modelsTotal} tracked`,
    color: "4f46e5",
  });
  writeJson("badges/free-endpoints.json", {
    schemaVersion: 1,
    label: "ai0006 :free APIs",
    message: `${newCounts.freeModelsLive} live`,
    color: "10b981",
  });
  writeJson("badges/mcp-servers.json", {
    schemaVersion: 1,
    label: "ai0006 MCP servers",
    message: `${newCounts.mcpServers} indexed`,
    color: "0ea5e9",
  });

  // Refresh snapshot lines in README.md and METHODOLOGY.md
  const readmePath = path.join(ROOT, "README.md");
  let readme = fs.readFileSync(readmePath, "utf8");
  readme = readme.replace(
    /^> \*\*Snapshot:\*\* .*$/m,
    `> **Snapshot:** \`${effectiveUpdatedAt}\` · **Models Tracked:** \`${newCounts.modelsTotal}\` · **Leaderboards:** \`${newCounts.leaderboards}\` · **Free Endpoints:** \`${newCounts.freeModelsLive}\` · **MCP Servers:** \`${newCounts.mcpServers}\``
  );
  fs.writeFileSync(readmePath, readme, "utf8");

  const methPath = path.join(ROOT, "METHODOLOGY.md");
  let meth = fs.readFileSync(methPath, "utf8");
  meth = meth
    .replace(/^- \*\*Snapshot Date:\*\* .*$/m, `- **Snapshot Date:** \`${effectiveUpdatedAt}\``)
    .replace(/^- \*\*Synced Timestamp:\*\* .*$/m, `- **Synced Timestamp:** \`${syncedAt}\``)
    .replace(/^- \*\*Models Tracked:\*\* .*$/m, `- **Models Tracked:** \`${newCounts.modelsTotal}\``)
    .replace(/^- \*\*Live Free Endpoints:\*\* .*$/m, `- **Live Free Endpoints:** \`${newCounts.freeModelsLive}\``)
    .replace(/^- \*\*MCP Servers Indexed:\*\* .*$/m, `- **MCP Servers Indexed:** \`${newCounts.mcpServers}\``);
  fs.writeFileSync(methPath, meth, "utf8");

  // Refresh header in awesome-free-llm-api.md when counts or endpoints change
  const freeMdPath = path.join(ROOT, "awesome-free-llm-api.md");
  let freeMd = fs.readFileSync(freeMdPath, "utf8");
  freeMd = freeMd
    .replace(/^# Awesome Free LLM APIs \(Live Radar · .*?\)$/m, `# Awesome Free LLM APIs (Live Radar · ${effectiveUpdatedAt})`)
    .replace(
      /\[!\[Live Free LLM APIs\]\(https:\/\/img\.shields\.io\/badge\/free_endpoints-[^)]+\)\]\(https:\/\/ai0006\.com\/free-llm-api\)/,
      `[![Live Free LLM APIs](https://img.shields.io/badge/free_endpoints-${newCounts.freeModelsLive}_live-10b981)](https://ai0006.com/free-llm-api)`
    )
    .replace(
      /^## 1\. Live OpenRouter Free Endpoints \(\d+ Active\)$/m,
      `## 1. Live OpenRouter Free Endpoints (${nextFreeModels.length} Active)`
    )
    .replace(
      /^Synced `[^`]+` from OpenRouter catalog \(`data\/free-models\.json`\):$/m,
      `Synced \`${effectiveUpdatedAt}\` from OpenRouter catalog (\`data/free-models.json\`):`
    );

  if (freeChanged) {
    const rows = nextFreeModels.map((m) => {
      const ctx = fmtCtx(m.contextLength);
      const ow = m.openWeights ? "Yes" : "No";
      const desc = truncateDesc(m.description, 140);
      return `| [\`${m.id}\`](${m.ai0006ModelUrl}) | ${m.provider} | ${ctx} | ${m.modality} | ${ow} | ${desc} |`;
    });
    const tableBlock = [
      "| Model ID | Provider | Context | Modality | Open Weights | Notes |",
      "| :--- | :--- | :---: | :--- | :---: | :--- |",
      ...rows,
    ].join("\n");
    freeMd = freeMd.replace(
      /\| Model ID \| Provider \| Context \| Modality \| Open Weights \| Notes \|\n\| :--- \| :--- \| :---: \| :--- \| :---: \| :--- \|\n(?:\|.*\|\n)+/,
      `${tableBlock}\n`
    );
  }
  fs.writeFileSync(freeMdPath, freeMd, "utf8");

  console.log(`Synced snapshot for ${effectiveUpdatedAt}: models=${newCounts.modelsTotal}, free=${newCounts.freeModelsLive}, mcp=${newCounts.mcpServers}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
