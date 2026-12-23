#!/usr/bin/env node
/**
 * claude-official-latest 市场同步脚本（手动运行，无后台自动化）
 *
 * 作用：
 *   1. 读取上游 anthropics/claude-plugins-official 的最新 marketplace.json；
 *   2. 对所有 GitHub 来源条目，解析对应仓库（或指定 ref）的最新 commit SHA；
 *   3. 把上游 55 个仓库内相对路径插件改写成指向主仓最新 SHA 的 git-subdir；
 *   4. 简单校验新 SHA 下 .claude-plugin/plugin.json 仍存在，失败则保留上游原 sha；
 *   5. 写出 marketplace.json（条目不带 version，由 ZCode 比较 source.sha 识别更新）。
 *
 * 用法：
 *   node sync.mjs            # 同步并写入
 *   node sync.mjs --check    # 只检查是否有条目 pin 可前进，不写文件（有变化退出码 1）
 *
 * 依赖：本机已登录的 `gh` CLI。
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = dirname(fileURLToPath(import.meta.url));
const MANIFEST_PATH = join(ROOT, "marketplace.json");
const REPORT_PATH = join(ROOT, "sync-report.json");
const CHECK_ONLY = process.argv.includes("--check");

const UPSTREAM_REPO = "anthropics/claude-plugins-official";
const UPSTREAM_GIT_URL = `https://github.com/${UPSTREAM_REPO}.git`;
const MARKETPLACE_NAME = "claude-official-latest";
const MARKETPLACE_DESCRIPTION =
  "Mirror of claude-plugins-official with each entry advanced to its upstream latest commit (local manual sync).";
const BATCH_SIZE = 20;

function gh(args) {
  return execFileSync("gh", args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function ghJson(args) {
  const out = gh(args);
  try {
    return JSON.parse(out);
  } catch (error) {
    throw new Error(`Failed to parse gh output: ${error instanceof Error ? error.message : String(error)}\n${out.slice(0, 500)}`);
  }
}

/** GraphQL 批量查询允许部分别名失败（例如上游仓库不存在），尽量从 stdout 解析 data。 */
function ghGraphql(query) {
  try {
    return JSON.parse(gh(["api", "graphql", "-f", `query=${query}`]));
  } catch (error) {
    const stdout = error && typeof error === "object" && "stdout" in error
      ? String(error.stdout ?? "").trim()
      : "";
    if (stdout) {
      try {
        return JSON.parse(stdout);
      } catch {
        // 落到下方抛错
      }
    }
    throw error;
  }
}

function gqlString(value) {
  return JSON.stringify(String(value));
}

function loadPreviousManifest() {
  if (!existsSync(MANIFEST_PATH)) return undefined;
  try {
    return JSON.parse(readFileSync(MANIFEST_PATH, "utf8"));
  } catch {
    return undefined;
  }
}

function fetchUpstream() {
  try {
    const sha = gh(["api", `repos/${UPSTREAM_REPO}/commits/HEAD`, "--jq", ".sha"]);
    if (!/^[0-9a-f]{40}$/u.test(sha)) throw new Error(`Unexpected sha: ${sha}`);
    const b64 = gh([
      "api",
      `repos/${UPSTREAM_REPO}/contents/.claude-plugin/marketplace.json?ref=${sha}`,
      "--jq",
      ".content",
    ]);
    const text = Buffer.from(b64.replace(/\s+/g, ""), "base64").toString("utf8");
    return { sha, manifest: JSON.parse(text), source: "github" };
  } catch (error) {
    // 网络/API 不可用时退回本机已刷新的官方市场快照
    const localPath = join(
      homedir(),
      ".zcode",
      "cli",
      "plugins",
      "marketplaces",
      "claude-plugins-official",
      ".claude-plugin",
      "marketplace.json",
    );
    if (existsSync(localPath)) {
      return {
        sha: undefined,
        manifest: JSON.parse(readFileSync(localPath, "utf8")),
        source: `local:${localPath}`,
        warning: `GitHub unavailable, used local snapshot: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    throw error;
  }
}

/** 把 GitHub 仓库地址或 owner/repo 规范成 owner/repo */
function parseGithubRepo(input) {
  if (typeof input !== "string" || !input.trim()) return undefined;
  const value = input.trim();
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(value)) {
    return value.replace(/\.git$/u, "");
  }
  const match = value.match(/github\.com[/:]([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?:[/?#]|$)/u);
  if (!match) return undefined;
  return `${match[1]}/${match[2]}`;
}

function splitRepo(repo) {
  const idx = repo.indexOf("/");
  return { owner: repo.slice(0, idx), name: repo.slice(idx + 1) };
}

/**
 * 批量解析 (repo, ref) 的提交：
 *   ref 为空 => default branch HEAD
 *   ref 非空 => 该 branch/tag 的当前 commit
 */
function resolveCommits(jobs) {
  const results = new Map();
  for (let i = 0; i < jobs.length; i += BATCH_SIZE) {
    const chunk = jobs.slice(i, i + BATCH_SIZE);
    const parts = [];
    chunk.forEach((job, idx) => {
      const { owner, name } = splitRepo(job.repo);
      const alias = `q${idx}`;
      if (job.ref) {
        parts.push(
          `${alias}: repository(owner: ${gqlString(owner)}, name: ${gqlString(name)}) { object(expression: ${gqlString(job.ref)}) { ... on Commit { oid } } }`,
        );
      } else {
        parts.push(
          `${alias}: repository(owner: ${gqlString(owner)}, name: ${gqlString(name)}) { defaultBranchRef { target { ... on Commit { oid } } } }`,
        );
      }
    });
    const query = `query { ${parts.join(" ")} }`;
    const response = ghGraphql(query);
    chunk.forEach((job, idx) => {
      const node = response?.data?.[`q${idx}`];
      const oid = job.ref
        ? node?.object?.oid
        : node?.defaultBranchRef?.target?.oid;
      if (typeof oid === "string" && /^[0-9a-f]{40}$/u.test(oid)) {
        results.set(job.key, oid);
      }
    });
  }
  return results;
}

/** 批量检查指定 sha:path 的 .claude-plugin/plugin.json 是否存在 */
function checkPluginManifestExists(checks) {
  const results = new Map();
  for (let i = 0; i < checks.length; i += BATCH_SIZE) {
    const chunk = checks.slice(i, i + BATCH_SIZE);
    const parts = [];
    chunk.forEach((check, idx) => {
      const { owner, name } = splitRepo(check.repo);
      const alias = `q${idx}`;
      parts.push(
        `${alias}: repository(owner: ${gqlString(owner)}, name: ${gqlString(name)}) { object(expression: ${gqlString(`${check.sha}:${check.manifestPath}`)}) { ... on Blob { oid } } }`,
      );
    });
    const query = `query { ${parts.join(" ")} }`;
    let response;
    try {
      response = ghGraphql(query);
    } catch {
      // 校验批次整体失败时保守回退：标记为未通过，由调用方保留上游原 pin
      chunk.forEach((check) => results.set(check.key, false));
      continue;
    }
    chunk.forEach((check, idx) => {
      const node = response?.data?.[`q${idx}`];
      results.set(check.key, Boolean(node?.object?.oid));
    });
  }
  return results;
}

function normalizeUpstreamEntry(entry, index) {
  const rawSource = entry.source;
  if (typeof rawSource === "string") {
    if (!rawSource.startsWith("./")) {
      return { error: `unsupported string source: ${rawSource}` };
    }
    const subPath = rawSource.replace(/^\.\//u, "").replace(/\/+$/u, "");
    return {
      kind: "relative",
      repo: UPSTREAM_REPO,
      url: UPSTREAM_GIT_URL,
      path: subPath,
      ref: undefined,
      originalSha: undefined,
      jobKey: `${UPSTREAM_REPO}|HEAD`,
    };
  }
  if (!rawSource || typeof rawSource !== "object") {
    return { error: "missing source" };
  }
  const sourceKind = typeof rawSource.source === "string" ? rawSource.source : "";
  if (sourceKind === "command") {
    return { skipped: `command source is not mirrorable` };
  }
  if (!["url", "git-subdir", "git", "github"].includes(sourceKind)) {
    return { error: `unsupported source kind: ${sourceKind || "(empty)"}` };
  }
  const repoInput =
    sourceKind === "github" ? rawSource.repo : rawSource.url;
  const repo = parseGithubRepo(repoInput);
  if (!repo) {
    return { error: `cannot parse GitHub repo from: ${String(repoInput).slice(0, 120)}` };
  }
  const path = typeof rawSource.path === "string" && rawSource.path.trim()
    ? rawSource.path.trim().replace(/^\.\//u, "").replace(/\/+$/u, "")
    : undefined;
  const ref = typeof rawSource.ref === "string" && rawSource.ref.trim()
    ? rawSource.ref.trim()
    : undefined;
  const originalSha =
    typeof rawSource.sha === "string"
      ? rawSource.sha
      : typeof rawSource.commit === "string"
        ? rawSource.commit
        : undefined;
  return {
    kind: "remote",
    repo,
    url: `https://github.com/${repo}.git`,
    path,
    ref,
    originalSha,
    jobKey: `${repo}|${ref ?? "HEAD"}`,
    index,
  };
}

function main() {
  const upstream = fetchUpstream();
  const upstreamPlugins = Array.isArray(upstream.manifest?.plugins)
    ? upstream.manifest.plugins
    : [];
  if (upstreamPlugins.length === 0) {
    throw new Error("Upstream marketplace has no plugins");
  }

  const previous = loadPreviousManifest();
  const previousByName = new Map(
    (previous?.plugins ?? []).map((entry) => [entry.name, entry]),
  );

  const warnings = [];
  if (upstream.warning) warnings.push(upstream.warning);

  const normalized = [];
  const jobsByKey = new Map();
  const skipped = [];

  upstreamPlugins.forEach((entry, index) => {
    const info = normalizeUpstreamEntry(entry, index);
    if ("skipped" in info) {
      skipped.push({ name: entry.name, reason: info.skipped });
      return;
    }
    if ("error" in info) {
      warnings.push(`${entry.name}: ${info.error} (kept upstream entry)`);
      normalized.push({ entry, info: null });
      return;
    }
    normalized.push({ entry, info });
    if (!jobsByKey.has(info.jobKey)) {
      jobsByKey.set(info.jobKey, {
        key: info.jobKey,
        repo: info.repo,
        ref: info.ref,
      });
    }
  });

  const resolved = resolveCommits([...jobsByKey.values()]);
  if (!resolved.has(`${UPSTREAM_REPO}|HEAD`) && normalized.some((item) => item.info?.kind === "relative")) {
    warnings.push(`Could not resolve ${UPSTREAM_REPO} HEAD; relative plugins keep upstream source`);
  }

  const planned = [];
  for (const { entry, info } of normalized) {
    if (!info) {
      planned.push({ entry, source: null, resolvedSha: undefined, changed: false, reason: "unmirrored-unsupported" });
      continue;
    }
    const resolvedSha = resolved.get(info.jobKey) ?? info.originalSha;
    const outputSource =
      resolvedSha
        ? info.path
          ? {
              source: "git-subdir",
              url: info.url,
              path: info.path,
              sha: resolvedSha,
            }
          : {
              source: "git",
              url: info.url,
              sha: resolvedSha,
            }
        : null;
    const prev = previousByName.get(entry.name);
    const prevSha =
      prev && prev.source && typeof prev.source === "object" ? prev.source.sha : undefined;
    planned.push({
      entry,
      info,
      source: outputSource,
      resolvedSha,
      changed: Boolean(resolvedSha && prevSha && resolvedSha !== prevSha),
      newEntry: prevSha !== resolvedSha,
      reason: resolvedSha ? undefined : "no-resolvable-sha",
    });
  }

  // 只校验“准备前进到新 SHA”的条目；校验失败回退到上游原 sha
  const checksToRun = [];
  for (const item of planned) {
    if (!item.info || !item.source) continue;
    const { info, entry, resolvedSha } = item;
    if (!resolvedSha) continue;
    if (info.kind !== "relative" && resolvedSha === info.originalSha) continue;
    const manifestPath = info.path
      ? `${info.path}/.claude-plugin/plugin.json`
      : ".claude-plugin/plugin.json";
    item.manifestPath = manifestPath;
    checksToRun.push({
      key: entry.name,
      repo: info.repo,
      sha: resolvedSha,
      manifestPath,
    });
  }
  const validation =
    checksToRun.length > 0 ? checkPluginManifestExists(checksToRun) : new Map();
  const validationFailed = [];
  for (const item of planned) {
    if (!item.info || !item.source) continue;
    const ok = validation.get(item.entry.name);
    if (ok === true) continue;
    const { info } = item;
    if (info.originalSha && info.originalSha !== item.resolvedSha) {
      // 回退到上游原 pin（上游已发布过，按原样保留）
      validationFailed.push({
        name: item.entry.name,
        repo: info.repo,
        triedSha: item.resolvedSha,
        fallbackSha: info.originalSha,
        manifestPath: item.manifestPath,
      });
      item.resolvedSha = info.originalSha;
      item.source = info.path
        ? { source: "git-subdir", url: info.url, path: info.path, sha: info.originalSha }
        : { source: "git", url: info.url, sha: info.originalSha };
      item.validationFailed = true;
    } else if (info.kind === "relative") {
      // 相对路径无法回退，保持上游相对路径（ZCode 本地没有该目录，可能安装失败）——记录并跳过该条目
      validationFailed.push({
        name: item.entry.name,
        repo: info.repo,
        triedSha: item.resolvedSha,
        fallbackSha: null,
        manifestPath: item.manifestPath,
      });
      item.drop = true;
    }
  }

  const plugins = [];
  const state = { syncedAt: new Date().toISOString(), upstreamRepo: UPSTREAM_REPO, upstreamManifestSha: upstream.sha ?? null, plugins: {} };
  let updatedCount = 0;
  let addedCount = 0;
  let removedVersionCount = 0;

  for (const item of planned) {
    const { entry } = item;
    if (item.drop) continue;
    if (!item.source) {
      // 不支持/无法解析的条目：按上游原样保留（理论上只有 command 等，已被 skip）
      plugins.push(entry);
      continue;
    }
    const next = { ...entry };
    if ("version" in next) {
      delete next.version;
      removedVersionCount += 1;
    }
    next.source = item.source;
    plugins.push(next);

    const prev = previousByName.get(entry.name);
    const prevSha = prev?.source && typeof prev.source === "object" ? prev.source.sha : undefined;
    if (!prev) addedCount += 1;
    else if (prevSha !== item.resolvedSha) updatedCount += 1;

    state.plugins[entry.name] = {
      repo: item.info.repo,
      path: item.info.path ?? null,
      ref: item.info.ref ?? null,
      sha: item.resolvedSha,
      previousSha: prevSha ?? null,
      upstreamSha: item.info.originalSha ?? null,
      validationFailed: Boolean(item.validationFailed),
    };
  }

  const manifest = {
    name: MARKETPLACE_NAME,
    description: MARKETPLACE_DESCRIPTION,
    owner: { name: "Local mirror of Anthropic Claude plugins marketplace" },
    ...(upstream.manifest.renames ? { renames: upstream.manifest.renames } : {}),
    plugins,
  };

  const previousJson = JSON.stringify(previous?.plugins ?? null);
  const nextJson = JSON.stringify(plugins);
  const anyChange = previousJson !== nextJson;

  const report = {
    syncedAt: state.syncedAt,
    upstreamManifestSource: upstream.source,
    upstreamManifestSha: upstream.sha ?? null,
    totalUpstream: upstreamPlugins.length,
    totalMirrored: plugins.length,
    added: addedCount,
    updatedPins: updatedCount,
    removedVersionFields: removedVersionCount,
    skipped,
    validationFailed,
    warnings,
    changes: Object.entries(state.plugins)
      .filter(([, v]) => v.previousSha && v.sha !== v.previousSha)
      .map(([name, v]) => ({ name, from: v.previousSha, to: v.sha })),
  };

  if (CHECK_ONLY) {
    writeFileSync(REPORT_PATH.replace(/sync-report\.json$/u, "sync-check.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
    console.log(`CHECK: ${anyChange ? "CHANGED" : "UP-TO-DATE"} — mirrored=${plugins.length}, added=${addedCount}, updatedPins=${updatedCount}, validationFailed=${validationFailed.length}, skipped=${skipped.length}`);
    if (validationFailed.length) console.log(`validationFailed: ${validationFailed.map((x) => x.name).join(", ")}`);
    process.exitCode = anyChange ? 1 : 0;
    return;
  }

  writeFileSync(MANIFEST_PATH, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  writeFileSync(REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  console.log(`Wrote ${MANIFEST_PATH}`);
  console.log(`mirrored=${plugins.length}/${upstreamPlugins.length} added=${addedCount} updatedPins=${updatedCount} validationFailed=${validationFailed.length} skipped=${skipped.length}`);
  if (skipped.length) {
    console.log(`skipped: ${skipped.map((x) => `${x.name}(${x.reason})`).join(", ")}`);
  }
  if (validationFailed.length) {
    console.log(`validationFailed: ${validationFailed.map((x) => x.name).join(", ")}`);
  }
  if (warnings.length) {
    for (const w of warnings.slice(0, 20)) console.log(`warn: ${w}`);
  }
}

main();
