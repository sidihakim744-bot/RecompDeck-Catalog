// Import mapping: one complete upstream fixture for the richer metadata
// fields (genre, players, downloads, features, hero, credits, released,
// tags), their invalid-value degradations, the filled-field summary counts,
// and the preservedCache() decision that keeps resolved caches intact when
// the catalog is re-imported.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CONSOLE_ALIASES,
  convertUpstreamCatalog,
  deriveConsole,
  mappedConsoleSlug,
  normalizeConsoleLabel,
  normalizeUpstreamEntry,
  otherConsoleReclassification,
  preservedCache,
} from "../scripts/import-recomplauncher.js";
import { slugify } from "../scripts/lib/repository.js";
import type { ReleaseCache } from "../scripts/lib/types.js";

const UPSTREAM_URL = "https://recomplauncher.com/pc-catalog.json";

function upstreamFixture(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "game-recomp",
    name: "Game Recompiled",
    game: "Game (original)",
    origin: "n64",
    repo: "Owner/Game",
    author: "Owner",
    blurb: "Game, recompiled for PC.",
    license: "MIT",
    genre: "rpg",
    players: 42,
    downloads: 123456,
    features: ["Widescreen", "", "  Save states  ", "widescreen"],
    hero: "https://example.com/hero.jpg",
    media: [
      { host: "YouTube", type: "youtube", url: "https://www.youtube.com/watch?v=abc123" },
      { host: "discord.gg", type: "link", url: "https://discord.gg/xyz" },
    ],
    icon: "https://example.com/icon.png",
    credits: "Alice\nBob",
    released: "2024-03-02",
    tags: ["Mods", "HD Textures", "mods"],
    systems: ["windows", "linux"],
    assets: { windows: "Game-*-Windows.zip" },
    ...overrides,
  };
}

test("normalizeUpstreamEntry maps genre, players, downloads, features, hero, credits, released, tags", () => {
  const result = normalizeUpstreamEntry(upstreamFixture(), UPSTREAM_URL);
  assert.ok(result.ok);
  assert.deepEqual(result.project.genres, ["rpg"]);
  assert.equal(result.project.players, 42);
  assert.equal(result.project.downloads, 123456);
  assert.deepEqual(result.project.features, ["Widescreen", "Save states"]);
  assert.equal(result.project.hero, "https://example.com/hero.jpg");
  assert.deepEqual(result.project.media, [
    "https://www.youtube.com/watch?v=abc123",
    "https://discord.gg/xyz",
  ]);
  assert.equal(result.project.icon, "https://example.com/icon.png");
  assert.equal(result.project.credits, "Alice\nBob");
  assert.equal(result.project.released, "2024-03-02");
  assert.deepEqual(result.project.tags, ["Mods", "HD Textures"]);
});

test("normalizeUpstreamEntry stamps soon when an entry has no asset pattern, asset list or tag", () => {
  const noAssets = normalizeUpstreamEntry(upstreamFixture({ assets: undefined }), UPSTREAM_URL);
  assert.ok(noAssets.ok);
  assert.equal(noAssets.project.status, "soon");
  const emptyAssets = normalizeUpstreamEntry(upstreamFixture({ assets: {} }), UPSTREAM_URL);
  assert.ok(emptyAssets.ok);
  assert.equal(emptyAssets.project.status, "soon");
});

test("normalizeUpstreamEntry stamps available when an asset pattern or a tag is present", () => {
  const withPattern = normalizeUpstreamEntry(upstreamFixture(), UPSTREAM_URL);
  assert.ok(withPattern.ok);
  assert.equal(withPattern.project.status, "available");
  const withTag = normalizeUpstreamEntry(
    upstreamFixture({ assets: undefined, tag: "v1.2.3" }),
    UPSTREAM_URL,
  );
  assert.ok(withTag.ok);
  assert.equal(withTag.project.status, "available");
});

test("normalizeUpstreamEntry filters non-http(s) media URLs, de-duplicates and caps at 12", () => {
  const many = Array.from({ length: 15 }, (_, i) => ({
    host: "example.com",
    type: "link",
    url: `https://example.com/media/${i}`,
  }));
  const result = normalizeUpstreamEntry(
    upstreamFixture({
      media: [
        { host: "YouTube", type: "youtube", url: "https://www.youtube.com/watch?v=abc123" },
        { host: "files", type: "link", url: "ftp://example.com/file.zip" },
        { host: "evil", type: "link", url: "javascript:alert(1)" },
        { host: "relative", type: "link", url: "/local/page" },
        { host: "nourl", type: "link" },
        { host: "badurl", type: "link", url: 42 },
        "https://example.com/bare-string-entry",
        "http://example.com/plain-http-allowed",
        { host: "YouTube", type: "youtube", url: "https://www.youtube.com/watch?v=abc123" },
        ...many,
      ],
      icon: "http://example.com/icon-plain-http.png",
    }),
    UPSTREAM_URL,
  );
  assert.ok(result.ok);
  assert.equal(result.project.media.length, 12, "media is capped at the schema maximum of 12");
  assert.deepEqual(result.project.media.slice(0, 3), [
    "https://www.youtube.com/watch?v=abc123",
    "https://example.com/bare-string-entry",
    "http://example.com/plain-http-allowed",
  ]);
  assert.ok(!result.project.media.some((url) => url.startsWith("ftp:") || url.startsWith("javascript:")));
  assert.equal(result.project.icon, "http://example.com/icon-plain-http.png");
});

test("normalizeUpstreamEntry nulls a non-http(s) icon and empties unusable media", () => {
  const result = normalizeUpstreamEntry(
    upstreamFixture({ media: [{ url: "ftp://example.com/x" }, 42, null], icon: "ftp://example.com/i.png" }),
    UPSTREAM_URL,
  );
  assert.ok(result.ok);
  assert.deepEqual(result.project.media, []);
  assert.equal(result.project.icon, null);
  const missing = normalizeUpstreamEntry(upstreamFixture({ media: undefined, icon: "" }), UPSTREAM_URL);
  assert.ok(missing.ok);
  assert.deepEqual(missing.project.media, []);
  assert.equal(missing.project.icon, null);
});

test("normalizeUpstreamEntry keeps a bare released year verbatim", () => {
  const result = normalizeUpstreamEntry(upstreamFixture({ released: "2024" }), UPSTREAM_URL);
  assert.ok(result.ok);
  assert.equal(result.project.released, "2024");
});

test("normalizeUpstreamEntry degrades invalid counts to null and floors floats", () => {
  const negative = normalizeUpstreamEntry(upstreamFixture({ players: -1, downloads: -5 }), UPSTREAM_URL);
  assert.ok(negative.ok);
  assert.equal(negative.project.players, null);
  assert.equal(negative.project.downloads, null);
  const words = normalizeUpstreamEntry(upstreamFixture({ players: "many", downloads: "lots" }), UPSTREAM_URL);
  assert.ok(words.ok);
  assert.equal(words.project.players, null);
  assert.equal(words.project.downloads, null);
  const floats = normalizeUpstreamEntry(upstreamFixture({ players: 12.9, downloads: 100.2 }), UPSTREAM_URL);
  assert.ok(floats.ok);
  assert.equal(floats.project.players, 12);
  assert.equal(floats.project.downloads, 100);
});

test("normalizeUpstreamEntry keeps only http(s) heroes and nulls empty strings", () => {
  const http = normalizeUpstreamEntry(upstreamFixture({ hero: "http://example.com/hero.jpg" }), UPSTREAM_URL);
  assert.ok(http.ok);
  assert.equal(http.project.hero, "http://example.com/hero.jpg");
  const ftp = normalizeUpstreamEntry(upstreamFixture({ hero: "ftp://example.com/hero.jpg" }), UPSTREAM_URL);
  assert.ok(ftp.ok);
  assert.equal(ftp.project.hero, null);
  const empty = normalizeUpstreamEntry(
    upstreamFixture({ credits: "   ", released: "", genre: "" }),
    UPSTREAM_URL,
  );
  assert.ok(empty.ok);
  assert.equal(empty.project.credits, null);
  assert.equal(empty.project.released, null);
  assert.deepEqual(empty.project.genres, []);
});

test("normalizeUpstreamEntry filters non-string list entries from features and tags", () => {
  const result = normalizeUpstreamEntry(
    upstreamFixture({ features: ["Real", 42, null], tags: [7, "Mods"] }),
    UPSTREAM_URL,
  );
  assert.ok(result.ok);
  assert.deepEqual(result.project.features, ["Real"]);
  assert.deepEqual(result.project.tags, ["Mods"]);
});

test("convertUpstreamCatalog counts filled fields on the deduped projects", () => {
  const result = convertUpstreamCatalog(
    {
      updated: "2026-01-01T00:00:00Z",
      apps: [
        upstreamFixture(),
        upstreamFixture({
          id: "other-game",
          repo: "Owner/Other",
          name: "Other Game",
          genre: "",
          players: null,
          downloads: null,
          features: [],
          hero: "",
          media: [],
          icon: "",
          credits: "",
          released: "",
          tags: [],
        }),
      ],
    },
    UPSTREAM_URL,
  );
  assert.equal(result.projects.length, 2);
  assert.deepEqual(result.stats.filled, {
    genres: 1,
    tags: 1,
    players: 1,
    downloads: 1,
    features: 1,
    hero: 1,
    media: 1,
    icon: 1,
    credits: 1,
    released: 1,
  });
});

function seedCache(): ReleaseCache {
  return {
    repository: "Owner/Game",
    etag: null,
    fetched_at: "2026-01-01T00:00:00.000Z",
    tag_name: "v1.0.0",
    name: "v1.0.0",
    published_at: null,
    assets: [],
    source: "upstream-import",
  };
}

test("preservedCache keeps a resolved github-api cache verbatim on re-import", () => {
  const resolved: ReleaseCache = {
    ...seedCache(),
    etag: 'W/"abc"',
    source: "github-api",
  };
  const outcome = preservedCache(resolved, seedCache(), "Owner/Game");
  assert.equal(outcome.preserved, "resolved");
  assert.deepEqual(outcome.cache, resolved);
});

test("preservedCache carries repository metadata into a fresh seed", () => {
  const meta = {
    etag: 'W/"abc"',
    fetched_at: "2026-01-01T00:00:00.000Z",
    description: "From the repo.",
    homepage: null,
    license: "MIT",
    topics: ["n64"],
    pushed_at: null,
    archived: false,
  };
  const outcome = preservedCache({ ...seedCache(), repository_meta: meta }, seedCache(), "owner/game");
  assert.equal(outcome.preserved, "repository-meta");
  assert.deepEqual(outcome.cache.repository_meta, meta);
  assert.equal(outcome.cache.source, "upstream-import");
});

test("preservedCache falls back to the seed for other repositories or plain seeds", () => {
  const resolvedOther: ReleaseCache = {
    ...seedCache(),
    repository: "Other/Game",
    source: "github-api",
  };
  const mismatch = preservedCache(resolvedOther, seedCache(), "Owner/Game");
  assert.equal(mismatch.preserved, null);
  assert.equal(mismatch.cache.repository, "Owner/Game");
  const plain = preservedCache(seedCache(), seedCache(), "Owner/Game");
  assert.equal(plain.preserved, null);
  const missing = preservedCache(null, seedCache(), "Owner/Game");
  assert.equal(missing.preserved, null);
});

// --- Console derivation: origin wins, about.platforms only as fallback ---

test("deriveConsole: a present origin always wins over about.platforms", () => {
  assert.deepEqual(deriveConsole("n64", ["Wii", "Nintendo 64"]), {
    console: "n64",
    source: "origin",
  });
  const result = normalizeUpstreamEntry(
    upstreamFixture({ origin: "gc", about: { platforms: ["Wii"] } }),
    UPSTREAM_URL,
  );
  assert.ok(result.ok);
  assert.equal(result.project.console, "gc");
  assert.equal(result.consoleSource, "origin");
});

test("deriveConsole: long origin names normalise through the alias table", () => {
  assert.equal(deriveConsole("Nintendo 64", []).console, "n64");
  assert.equal(deriveConsole("PlayStation", []).console, "ps1");
  assert.equal(deriveConsole("Super Nintendo", []).console, "snes");
  assert.equal(deriveConsole("Xbox Series X|S", []).console, "xseries");
  assert.equal(deriveConsole("TurboGrafx-16", []).console, "pce");
  assert.equal(deriveConsole("CD-i", []).console, "cdi");
  assert.equal(deriveConsole("Sega Mega Drive/Genesis", []).console, "genesis");
  // Unknown origins keep their kebab slug rather than becoming null.
  assert.equal(deriveConsole("Commodore 64", []).console, "commodore-64");
});

test("deriveConsole: upstream short codes are never renamed", () => {
  const upstreamCodes = [
    "pc", "x360", "ps1", "xbox", "n64", "ps2", "switch", "ps4", "snes", "ps3",
    "gc", "arcade", "wii", "gba", "mobile", "psp", "3ds", "ds", "nes",
    "switch2", "genesis", "dc", "other", "gb", "amiga", "vita", "cdi", "wiiu",
    "ps5", "gbc", "saturn", "pce", "s32x", "vb", "gg", "xone", "xseries",
  ];
  for (const code of upstreamCodes) {
    assert.equal(normalizeConsoleLabel(code), code, code);
    assert.equal(deriveConsole(code, []).console, code, code);
  }
});

test("deriveConsole: without origin, the first mappable platform wins", () => {
  assert.deepEqual(deriveConsole(null, ["Nintendo GameCube"]), {
    console: "gc",
    source: "derived-mapped",
  });
  assert.deepEqual(deriveConsole("", ["Wii", "Nintendo 64"]), {
    console: "wii",
    source: "derived-mapped",
  });
  // Unmappable labels are skipped in favour of a later mappable one.
  assert.deepEqual(deriveConsole(undefined, ["Totally Imaginary Console", "Nintendo 64"]), {
    console: "n64",
    source: "derived-mapped",
  });
  const result = normalizeUpstreamEntry(
    upstreamFixture({ origin: "", about: { platforms: ["Super Nintendo Entertainment System"] } }),
    UPSTREAM_URL,
  );
  assert.ok(result.ok);
  assert.equal(result.project.console, "snes");
  assert.equal(result.consoleSource, "derived-mapped");
});

test("deriveConsole: wholly unmapped platforms fall back to the first kebab slug", () => {
  assert.deepEqual(deriveConsole(null, ["Commodore C64/128/MAX", "Amstrad CPC"]), {
    console: "commodore-c64-128-max",
    source: "derived-unmapped",
  });
  assert.equal(deriveConsole(null, ["Some New Console"]).console, "some-new-console");
});

test("deriveConsole: no origin and no platforms stays null", () => {
  for (const origin of [null, undefined, "", "   ", 42]) {
    for (const platforms of [undefined, null, [], "  ", [42, null], ["!!!"]]) {
      assert.deepEqual(deriveConsole(origin, platforms), { console: null, source: "none" });
    }
  }
  // An origin with no usable slug also falls through to platforms/null.
  assert.deepEqual(deriveConsole("!!!", ["Nintendo 64"]), {
    console: "n64",
    source: "derived-mapped",
  });
  const result = normalizeUpstreamEntry(
    upstreamFixture({ origin: undefined, about: undefined }),
    UPSTREAM_URL,
  );
  assert.ok(result.ok);
  assert.equal(result.project.console, null);
  assert.equal(result.consoleSource, "none");
});

test("console aliases converge: same console, same final slug", () => {
  const groups: Array<[string, string[]]> = [
    ["n64", ["Nintendo 64", "n64", "N64"]],
    ["ps1", ["PlayStation", "PS1", "ps1"]],
    ["psp", ["PSP", "PlayStation Portable"]],
    ["vita", ["PS Vita", "PlayStation Vita", "vita"]],
    ["snes", ["Super Nintendo", "Super Nintendo Entertainment System", "SNES", "Super Famicom"]],
    ["genesis", ["Genesis", "Sega Mega Drive/Genesis", "Mega Drive"]],
    ["nes", ["NES", "Nintendo Entertainment System", "Family Computer"]],
    ["gc", ["GameCube", "Nintendo GameCube", "gc"]],
    ["dc", ["Dreamcast", "Sega Dreamcast", "dc"]],
    ["saturn", ["Saturn", "Sega Saturn"]],
    ["pce", ["TurboGrafx-16", "PC Engine", "pce"]],
    ["s32x", ["32X", "Sega 32X", "s32x"]],
    ["vb", ["Virtual Boy", "vb"]],
    ["gg", ["Game Gear", "Sega Game Gear", "gg"]],
    ["cdi", ["CD-i", "Philips CD-i", "cdi"]],
    ["switch2", ["Nintendo Switch 2", "switch2"]],
    ["xseries", ["Xbox Series X|S", "xseries"]],
    ["3ds", ["Nintendo 3DS", "3ds", "New Nintendo 3DS"]],
    ["pc", ["PC", "PC (Microsoft Windows)"]],
    ["mobile", ["Mobile", "Android", "iOS"]],
  ];
  for (const [expected, labels] of groups) {
    for (const label of labels) {
      assert.equal(normalizeConsoleLabel(label), expected, label);
      assert.equal(mappedConsoleSlug(label), expected, label);
    }
  }
});

test("console alias table has no slug claimed by two different consoles", () => {
  const claimed = new Map<string, string>();
  for (const [slug, aliases] of Object.entries(CONSOLE_ALIASES)) {
    for (const alias of aliases) {
      const key = slugify(alias);
      const previous = claimed.get(key);
      assert.ok(
        previous === undefined || previous === slug,
        `"${alias}" (slug "${key}") claimed by both "${previous}" and "${slug}"`,
      );
      claimed.set(key, slug);
    }
  }
});

test("otherConsoleReclassification: only a single proven console reclassifies an other", () => {
  // Proof: every platform label maps to one and the same slug.
  assert.equal(otherConsoleReclassification("other", ["Atari 2600"]), "atari-2600");
  assert.equal(otherConsoleReclassification("other", ["Arcade"]), "arcade");
  assert.equal(otherConsoleReclassification("other", ["Game Boy"]), "gb");
  assert.equal(otherConsoleReclassification("other", "Atari 2600"), "atari-2600");
  // Several labels for the same console still count as one console.
  assert.equal(otherConsoleReclassification("other", ["PlayStation", "PS1", "ps1"]), "ps1");
  assert.equal(otherConsoleReclassification("other", ["Sega Mega Drive/Genesis", "Genesis"]), "genesis");
  // Several distinct mapped consoles: no reclassification.
  assert.equal(otherConsoleReclassification("other", ["PC (Microsoft Windows)", "Xbox 360"]), null);
  assert.equal(otherConsoleReclassification("other", ["PlayStation 4", "Xbox One"]), null);
  // An unmapped label alongside a mappable one is not proof either.
  assert.equal(otherConsoleReclassification("other", ["Commodore C64/128/MAX", "Amiga"]), null);
  assert.equal(otherConsoleReclassification("other", ["Atari ST/STE", "Amiga"]), null);
  assert.equal(otherConsoleReclassification("other", ["ColecoVision", "Atari 2600"]), null);
  // No mappable platform at all.
  assert.equal(otherConsoleReclassification("other", ["Sega CD"]), null);
  assert.equal(otherConsoleReclassification("other", ["PC-9800 Series"]), null);
  assert.equal(otherConsoleReclassification("other", ["Leapster"]), null);
  assert.equal(otherConsoleReclassification("other", []), null);
  assert.equal(otherConsoleReclassification("other", null), null);
  assert.equal(otherConsoleReclassification("other", undefined), null);
  // "Other" itself never reclassifies, and a non-other console is never overwritten.
  assert.equal(otherConsoleReclassification("other", ["Other"]), null);
  assert.equal(otherConsoleReclassification("n64", ["Atari 2600"]), null);
  assert.equal(otherConsoleReclassification(null, ["Atari 2600"]), null);
});

test("convertUpstreamCatalog counts console derivations (pre-dedupe)", () => {
  const result = convertUpstreamCatalog(
    {
      updated: "2026-01-01T00:00:00Z",
      apps: [
        upstreamFixture(),
        upstreamFixture({
          id: "derived",
          repo: "Owner/Derived",
          name: "Derived Game",
          origin: "",
          about: { platforms: ["Nintendo 64"] },
        }),
        upstreamFixture({
          id: "unmapped",
          repo: "Owner/Unmapped",
          name: "Unmapped Game",
          origin: undefined,
          about: { platforms: ["Commodore C64/128/MAX"] },
        }),
        upstreamFixture({
          id: "none",
          repo: "Owner/None",
          name: "None Game",
          origin: undefined,
          about: undefined,
        }),
      ],
    },
    UPSTREAM_URL,
  );
  assert.deepEqual(result.stats.consoleDerivation, {
    origin: 1,
    "derived-mapped": 1,
    "derived-unmapped": 1,
    none: 1,
  });
  const byId = new Map(result.projects.map((project) => [project.id, project.console]));
  assert.equal(byId.get("owner-game"), "n64");
  assert.equal(byId.get("owner-derived"), "n64");
  assert.equal(byId.get("owner-unmapped"), "commodore-c64-128-max");
  assert.equal(byId.get("owner-none"), null);
});
