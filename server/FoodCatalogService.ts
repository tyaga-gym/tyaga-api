// 4-Tier Food Catalog Service:
//   L1: user_foods + user_recipes + top-30 frequent 14d entries (0 LLM tokens)
//   L2: CATALOG_DB FTS5 (when bound) + built-in CC0/RF seed fallback (0 LLM tokens)
//   L3: Open Food Facts API v2 gated strictly by NUT-01..NUT-11 into isolated ODbL table
//   Consensus: anonymized product_consensus_queue promotion at k >= 3 independent users.

import { normalizeRuFoodQuery, searchSeedCatalog } from "@tyaga-app/core/data/FoodCatalogSeed";
import {
  validateGs1Barcode,
  verifyNutritionItem,
  type CatalogFoodMatch,
  type FoodCategory,
  type WeightState,
} from "@tyaga-app/core/domain/NutritionVerifier";
import type { NutritionSyncV2Repository } from "./NutritionSyncV2Repository";

const OFF_CACHE_TTL_MS = 90 * 86_400_000;
const OFF_TIMEOUT_MS = 2500;

export class FoodCatalogService {
  private readonly doFetch: typeof fetch;

  constructor(
    private readonly catalogDb: D1Database | undefined,
    fetchImpl: typeof fetch = (input, init) => globalThis.fetch(input, init),
  ) {
    this.doFetch = (input, init) =>
      fetchImpl === globalThis.fetch ? globalThis.fetch(input, init) : fetchImpl(input, init);
  }

  /** L1 -> L2 resolution (0 AI tokens). */
  async searchLocal(
    query: string,
    syncRepo?: NutritionSyncV2Repository,
    limit = 5,
  ): Promise<CatalogFoodMatch[]> {
    const norm = normalizeRuFoodQuery(query);
    if (!norm) return [];
    const results: CatalogFoodMatch[] = [];

    if (syncRepo) {
      const recipes = await syncRepo.searchUserRecipes(norm, 2);
      for (const r of recipes) {
        const denom = r.cookedWeightGrams && r.cookedWeightGrams > 0 ? r.cookedWeightGrams : r.totalRawGrams;
        if (denom <= 0) continue;
        const factor = 100 / denom;
        results.push({
          sourceLayer: "L1_recipe",
          refId: r.id,
          canonicalName: r.name,
          brand: null,
          barcodeEan: null,
          defaultState: "cooked_boiled",
          yieldFactorDefault: r.totalRawGrams > 0 && r.cookedWeightGrams ? r.cookedWeightGrams / r.totalRawGrams : 1,
          defaultPackageGrams: r.servingsCount && r.cookedWeightGrams ? r.cookedWeightGrams / r.servingsCount : null,
          macrosPer100g: {
            kcal: Math.round(r.kcalTotal * factor * 10) / 10,
            proteinG: Math.round(r.proteinTotal * factor * 10) / 10,
            fatG: Math.round(r.fatTotal * factor * 10) / 10,
            carbsG: Math.round(r.carbsTotal * factor * 10) / 10,
            fiberG: Math.round(r.fiberTotal * factor * 10) / 10,
            polyolsG: 0,
            alcoholG: 0,
          },
          matchScore: 0.98,
          licenseAttribution: null,
          category: "prepared_dish",
        });
      }

      const userFoods = await syncRepo.searchUserFoods(norm, 3);
      for (const f of userFoods) {
        results.push({
          sourceLayer: "L1_user",
          refId: f.id,
          canonicalName: f.name,
          brand: f.brand,
          barcodeEan: f.barcodeEan,
          defaultState: f.defaultState,
          yieldFactorDefault: 1,
          defaultPackageGrams: f.defaultPackageG,
          macrosPer100g: {
            kcal: f.kcal100,
            proteinG: f.protein100,
            fatG: f.fat100,
            carbsG: f.carbs100,
            fiberG: f.fiber100,
            polyolsG: f.polyols100,
            alcoholG: 0,
          },
          matchScore: 0.96,
          licenseAttribution: null,
        });
      }
    }

    // L2: CATALOG_DB FTS5 if bound
    if (this.catalogDb && results.length < limit) {
      const ftsQuery = norm
        .split(" ")
        .filter((t) => t.length >= 2)
        .map((t) => `"${t.replaceAll('"', "")}"*`)
        .join(" ");
      if (ftsQuery) {
        const res = await this.catalogDb
          .prepare(
            `SELECT c.* FROM catalog_fts f
             JOIN catalog_foods c ON c.id = f.food_id
             WHERE catalog_fts MATCH ?
             LIMIT ?`,
          )
          .bind(ftsQuery, limit)
          .all<Record<string, unknown>>()
          .catch(() => ({ results: [] as Record<string, unknown>[] }));
        for (const r of res.results) {
          results.push({
            sourceLayer: "L2_catalog",
            refId: String(r.id),
            canonicalName: String(r.canonical_name_ru),
            brand: r.brand === null ? null : String(r.brand),
            barcodeEan: r.barcode_ean === null ? null : String(r.barcode_ean),
            defaultState: (r.default_state as WeightState) ?? "as_packaged",
            yieldFactorDefault: Number(r.yield_factor_default ?? 1),
            defaultPackageGrams: r.default_package_g === null ? null : Number(r.default_package_g),
            macrosPer100g: {
              kcal: Number(r.kcal_100),
              proteinG: Number(r.protein_100),
              fatG: Number(r.fat_100),
              carbsG: Number(r.carbs_100),
              fiberG: Number(r.fiber_100 ?? 0),
              polyolsG: Number(r.polyols_100 ?? 0),
              alcoholG: 0,
            },
            matchScore: 0.92,
            licenseAttribution: null,
            category: r.category as FoodCategory | undefined,
          });
        }
      }
    }

    // L2 built-in seed fallback (always available offline & in tests)
    if (results.length < limit) {
      const seen = new Set(results.map((x) => x.refId));
      for (const hit of searchSeedCatalog(norm, limit)) {
        if (!seen.has(hit.refId)) results.push(hit);
      }
    }

    return results.slice(0, limit);
  }

  /** L1 -> L2 -> isolated L3 Open Food Facts barcode lookup (strictly gated by NUT-01..NUT-11). */
  async lookupBarcode(
    rawEan: string,
    syncRepo?: NutritionSyncV2Repository,
  ): Promise<{ match: CatalogFoodMatch | null; rejectedReason?: string }> {
    const gs1 = validateGs1Barcode(rawEan);
    if (!gs1.valid) return { match: null, rejectedReason: "invalid_gs1_check_digit" };

    // L1: user's own foods
    if (syncRepo) {
      const own = await syncRepo.searchUserFoods(gs1.normalized, 1);
      if (own.length > 0 && own[0].barcodeEan === gs1.normalized) {
        const f = own[0];
        return {
          match: {
            sourceLayer: "L1_user",
            refId: f.id,
            canonicalName: f.name,
            brand: f.brand,
            barcodeEan: f.barcodeEan,
            defaultState: f.defaultState,
            yieldFactorDefault: 1,
            defaultPackageGrams: f.defaultPackageG,
            macrosPer100g: {
              kcal: f.kcal100,
              proteinG: f.protein100,
              fatG: f.fat100,
              carbsG: f.carbs100,
              fiberG: f.fiber100,
              polyolsG: f.polyols100,
              alcoholG: 0,
            },
            matchScore: 1,
            licenseAttribution: null,
          },
        };
      }
    }

    if (gs1.isLocalWeightCode) {
      // Prefixes 20..29 are store-internal weight barcodes: never query or cache globally
      return { match: null, rejectedReason: "local_weight_barcode" };
    }

    const now = Date.now();
    // L2: curated catalog
    if (this.catalogDb) {
      const cat = await this.catalogDb
        .prepare("SELECT * FROM catalog_foods WHERE barcode_ean = ?")
        .bind(gs1.normalized)
        .first<Record<string, unknown>>()
        .catch(() => null);
      if (cat) {
        return {
          match: {
            sourceLayer: "L2_catalog",
            refId: String(cat.id),
            canonicalName: String(cat.canonical_name_ru),
            brand: cat.brand === null ? null : String(cat.brand),
            barcodeEan: gs1.normalized,
            defaultState: (cat.default_state as WeightState) ?? "as_packaged",
            yieldFactorDefault: Number(cat.yield_factor_default ?? 1),
            defaultPackageGrams: cat.default_package_g === null ? null : Number(cat.default_package_g),
            macrosPer100g: {
              kcal: Number(cat.kcal_100),
              proteinG: Number(cat.protein_100),
              fatG: Number(cat.fat_100),
              carbsG: Number(cat.carbs_100),
              fiberG: Number(cat.fiber_100 ?? 0),
              polyolsG: Number(cat.polyols_100 ?? 0),
              alcoholG: 0,
            },
            matchScore: 1,
            licenseAttribution: null,
            category: cat.category as FoodCategory | undefined,
          },
        };
      }

      // L3 cache: strictly isolated ODbL table (Collective Database per ODbL §4.5)
      const cached = await this.catalogDb
        .prepare("SELECT * FROM off_barcode_cache WHERE barcode_ean = ? AND expires_at_ms > ?")
        .bind(gs1.normalized, now)
        .first<Record<string, unknown>>()
        .catch(() => null);
      if (cached) {
        return {
          match: {
            sourceLayer: "L3_off_cache",
            refId: gs1.normalized,
            canonicalName: String(cached.product_name_ru),
            brand: cached.brand === null ? null : String(cached.brand),
            barcodeEan: gs1.normalized,
            defaultState: "as_packaged",
            yieldFactorDefault: 1,
            defaultPackageGrams: cached.package_grams === null ? null : Number(cached.package_grams),
            macrosPer100g: {
              kcal: Number(cached.kcal_100),
              proteinG: Number(cached.protein_100),
              fatG: Number(cached.fat_100),
              carbsG: Number(cached.carbs_100),
              fiberG: Number(cached.fiber_100 ?? 0),
              polyolsG: 0,
              alcoholG: 0,
            },
            matchScore: 0.95,
            licenseAttribution: "Open Food Facts (ODbL 1.0)",
          },
        };
      }
    }

    // L3 external: Open Food Facts API v2
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), OFF_TIMEOUT_MS);
    try {
      const url = `https://world.openfoodfacts.org/api/v2/product/${gs1.normalized}.json?fields=product_name_ru,product_name,brands,product_quantity,nutriments`;
      const fn = this.doFetch;
      const res = await fn(url, {
        signal: ctrl.signal,
        headers: { "User-Agent": "TyagaNutritionBot/1.0 (+https://github.com/tyaga-gym)" },
      });
      if (!res.ok) return { match: null, rejectedReason: "off_not_found" };
      const data = (await res.json()) as {
        status?: number;
        product?: {
          product_name_ru?: string;
          product_name?: string;
          brands?: string;
          product_quantity?: string | number;
          nutriments?: Record<string, number | undefined>;
        };
      };
      if (data.status !== 1 || !data.product?.nutriments) {
        return { match: null, rejectedReason: "off_incomplete" };
      }
      const n = data.product.nutriments;
      const kcal = n["energy-kcal_100g"] ?? (n["energy-kj_100g"] !== undefined ? n["energy-kj_100g"] : undefined);
      const proteinG = n.proteins_100g;
      const fatG = n.fat_100g;
      const carbsG = n.carbohydrates_100g;
      if (kcal === undefined || proteinG === undefined || fatG === undefined || carbsG === undefined) {
        return { match: null, rejectedReason: "off_missing_macros" };
      }

      const verified = verifyNutritionItem({
        macrosPer100g: {
          kcal,
          proteinG,
          fatG,
          carbsG,
          fiberG: n.fiber_100g ?? 0,
        },
        portionGrams: 100,
        sourceType: "verified_barcode",
        originKind: "off_l3",
        barcodeEan: gs1.normalized,
      });
      if (verified.status === "REJECT") {
        return { match: null, rejectedReason: verified.violations[0]?.ruleId ?? "verifier_rejected" };
      }

      const nameRu = (data.product.product_name_ru || data.product.product_name || "").trim().slice(0, 120);
      if (!nameRu) return { match: null, rejectedReason: "off_no_name" };
      const brand = data.product.brands?.split(",")[0]?.trim().slice(0, 80) || null;
      const pkgRaw = Number(data.product.product_quantity);
      const packageGrams = Number.isFinite(pkgRaw) && pkgRaw > 0 && pkgRaw <= 5000 ? pkgRaw : null;
      const m = verified.normalizedMacrosPer100g;

      if (this.catalogDb) {
        await this.catalogDb
          .prepare(
            `INSERT INTO off_barcode_cache (
              barcode_ean, product_name_ru, brand, package_grams,
              kcal_100, protein_100, fat_100, carbs_100, fiber_100,
              license_notice, fetched_at_ms, expires_at_ms
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'Open Food Facts (ODbL 1.0)', ?, ?)
            ON CONFLICT(barcode_ean) DO UPDATE SET
              product_name_ru = excluded.product_name_ru,
              brand = excluded.brand,
              package_grams = excluded.package_grams,
              kcal_100 = excluded.kcal_100,
              protein_100 = excluded.protein_100,
              fat_100 = excluded.fat_100,
              carbs_100 = excluded.carbs_100,
              fiber_100 = excluded.fiber_100,
              fetched_at_ms = excluded.fetched_at_ms,
              expires_at_ms = excluded.expires_at_ms`,
          )
          .bind(gs1.normalized, nameRu, brand, packageGrams, m.kcal, m.proteinG, m.fatG, m.carbsG, m.fiberG, now, now + OFF_CACHE_TTL_MS)
          .run()
          .catch(() => {});
      }

      return {
        match: {
          sourceLayer: "L3_off_cache",
          refId: gs1.normalized,
          canonicalName: nameRu,
          brand,
          barcodeEan: gs1.normalized,
          defaultState: "as_packaged",
          yieldFactorDefault: 1,
          defaultPackageGrams: packageGrams,
          macrosPer100g: m,
          matchScore: 0.92,
          licenseAttribution: "Open Food Facts (ODbL 1.0)",
        },
      };
    } catch {
      return { match: null, rejectedReason: "off_network_error" };
    } finally {
      clearTimeout(timer);
    }
  }

  /** Submits an anonymized label reading into product_consensus_queue (no photos, no PII). */
  async submitConsensusVote(
    consensusKey: string,
    userHash: string,
    proposed: {
      nameRu: string;
      brand: string | null;
      barcodeEan: string | null;
      packageGrams: number | null;
      kcal100: number;
      protein100: number;
      fat100: number;
      carbs100: number;
      fiber100: number;
    },
  ): Promise<void> {
    if (!this.catalogDb) return;
    await this.catalogDb
      .prepare(
        `INSERT OR IGNORE INTO product_consensus_queue (id, consensus_key, user_hash, proposed_json, created_at_ms)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .bind(crypto.randomUUID(), consensusKey, userHash, JSON.stringify(proposed), Date.now())
      .run()
      .catch(() => {});
  }

  /** Promotes products with k >= 3 agreeing independent users (within TR CU 022/2011 rounding tolerance). */
  async promoteConsensusProducts(): Promise<number> {
    if (!this.catalogDb) return 0;
    const keysRes = await this.catalogDb
      .prepare(
        `SELECT consensus_key, COUNT(DISTINCT user_hash) AS votes
         FROM product_consensus_queue
         WHERE promoted_food_id IS NULL
         GROUP BY consensus_key
         HAVING votes >= 3
         LIMIT 50`,
      )
      .all<{ consensus_key: string; votes: number }>();

    let promoted = 0;
    for (const { consensus_key } of keysRes.results) {
      const rows = await this.catalogDb
        .prepare(
          "SELECT proposed_json FROM product_consensus_queue WHERE consensus_key = ? AND promoted_food_id IS NULL",
        )
        .bind(consensus_key)
        .all<{ proposed_json: string }>();
      const parsed = rows.results.map((r) => JSON.parse(r.proposed_json) as {
        nameRu: string;
        brand: string | null;
        barcodeEan: string | null;
        packageGrams: number | null;
        kcal100: number;
        protein100: number;
        fat100: number;
        carbs100: number;
        fiber100: number;
      });
      if (parsed.length < 3) continue;

      const spread = (vals: number[]) => Math.max(...vals) - Math.min(...vals);
      const median = (vals: number[]) => {
        const s = [...vals].sort((a, b) => a - b);
        return s[Math.floor(s.length / 2)];
      };
      if (
        spread(parsed.map((p) => p.protein100)) > 1.0 ||
        spread(parsed.map((p) => p.fat100)) > 1.0 ||
        spread(parsed.map((p) => p.carbs100)) > 1.0 ||
        spread(parsed.map((p) => p.kcal100)) > 15.0
      ) {
        continue;
      }

      const id = `rf_cons_${consensus_key.replace(/[^a-z0-9_]/gi, "_").slice(0, 48)}`;
      const now = Date.now();
      const first = parsed[0];
      const normName = normalizeRuFoodQuery(first.nameRu);
      await this.catalogDb.batch([
        this.catalogDb
          .prepare(
            `INSERT INTO catalog_foods (
              id, canonical_name_ru, brand, category, barcode_ean, default_state,
              yield_factor_default, default_package_g, kcal_100, protein_100, fat_100,
              carbs_100, fiber_100, polyols_100, origin_source, license_code,
              verified_count, updated_at_ms
            ) VALUES (?, ?, ?, 'other', ?, 'as_packaged', 1.0, ?, ?, ?, ?, ?, ?, 0, 'consensus_rf', 'OWN', ?, ?)
            ON CONFLICT(id) DO UPDATE SET verified_count = excluded.verified_count, updated_at_ms = excluded.updated_at_ms`,
          )
          .bind(
            id,
            first.nameRu,
            first.brand,
            first.barcodeEan,
            first.packageGrams,
            median(parsed.map((p) => p.kcal100)),
            median(parsed.map((p) => p.protein100)),
            median(parsed.map((p) => p.fat100)),
            median(parsed.map((p) => p.carbs100)),
            median(parsed.map((p) => p.fiber100)),
            parsed.length,
            now,
          ),
        this.catalogDb
          .prepare("INSERT INTO catalog_fts (food_id, search_text) VALUES (?, ?)")
          .bind(id, `${normName} ${first.brand ? normalizeRuFoodQuery(first.brand) : ""}`.trim()),
        this.catalogDb
          .prepare("UPDATE product_consensus_queue SET promoted_food_id = ? WHERE consensus_key = ?")
          .bind(id, consensus_key),
      ]);
      promoted++;
    }
    return promoted;
  }
}
