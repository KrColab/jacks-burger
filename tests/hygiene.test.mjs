import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readText = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

test("all JavaScript files pass node --check syntax validation", () => {
  const jsFiles = fs
    .readdirSync(path.join(ROOT, "js"))
    .filter((f) => f.endsWith(".js"))
    .map((f) => path.join("js", f));
  jsFiles.push("sw.js");

  for (const rel of jsFiles) {
    assert.doesNotThrow(() => {
      execFileSync(process.execPath, ["--check", path.join(ROOT, rel)], { stdio: "pipe" });
    }, `Syntax check failed for ${rel}`);
  }
});

test("manifest.json is valid JSON and targets /admin/", () => {
  const manifest = JSON.parse(readText("manifest.json"));
  assert.equal(manifest.start_url, "/admin/");
  assert.equal(manifest.display, "standalone");
  assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 2);
});

test(".gitignore excludes firestore.rules", () => {
  const lines = readText(".gitignore")
    .split(/\r?\n/)
    .map((l) => l.trim());
  assert.ok(lines.includes("firestore.rules"));
});

test("production scripts contain no console.log or console.debug calls", () => {
  const jsFiles = fs
    .readdirSync(path.join(ROOT, "js"))
    .filter((f) => f.endsWith(".js"))
    .map((f) => path.join("js", f));
  jsFiles.push("sw.js");

  for (const rel of jsFiles) {
    const content = readText(rel);
    assert.doesNotMatch(content, /\bconsole\.(log|debug)\s*\(/, `Found debug log in ${rel}`);
  }
});

test("all target=\"_blank\" links in index.html use rel=\"noopener noreferrer\"", () => {
  const html = readText("index.html");
  const tags = html.match(/<a\b[^>]*target="_blank"[^>]*>/gi) || [];
  assert.ok(tags.length > 0, "Expected external links in index.html");
  for (const tag of tags) {
    assert.match(tag, /rel="noopener noreferrer"/i, `Missing rel="noopener noreferrer" on: ${tag}`);
  }
});

test("admin, pricing, stats, redirect stubs, and 404 pages enforce noindex and strict referrer policy", () => {
  const protectedPages = [
    "admin/index.html",
    "admin-prices/index.html",
    "stats/index.html",
    "admin.html",
    "admin-prices.html",
    "stats.html",
    "404.html"
  ];
  for (const rel of protectedPages) {
    const html = readText(rel);
    assert.match(html, /<meta\s+name="robots"\s+content="noindex[^"]*"/i, `Missing noindex in ${rel}`);
    assert.match(
      html,
      /<meta\s+name="referrer"\s+content="strict-origin-when-cross-origin"/i,
      `Missing referrer policy in ${rel}`
    );
  }
});

test("robots.txt disallows private routes and sitemap.xml exposes only the public homepage", () => {
  const robots = readText("robots.txt");
  assert.match(robots, /^Disallow:\s*\/admin\b/m);
  assert.match(robots, /^Disallow:\s*\/admin-prices\b/m);
  assert.match(robots, /^Disallow:\s*\/stats\b/m);

  const sitemap = readText("sitemap.xml");
  const locs = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
  assert.deepEqual(locs, ["https://jacksburger.sk/"]);
});

test("no HTML or JS file references removed analytics.js", () => {
  const files = [
    "index.html",
    "admin/index.html",
    "admin-prices/index.html",
    "stats/index.html",
    "admin.html",
    "admin-prices.html",
    "stats.html",
    "404.html",
    "sw.js",
    ...fs
      .readdirSync(path.join(ROOT, "js"))
      .filter((f) => f.endsWith(".js"))
      .map((f) => path.join("js", f))
  ];
  for (const rel of files) {
    assert.doesNotMatch(readText(rel), /analytics\.js/, `Stale analytics.js reference in ${rel}`);
  }
});
