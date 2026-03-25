#!/usr/bin/env node

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import Database from "better-sqlite3";
import { homedir } from "os";
import { join } from "path";
import { mkdirSync } from "fs";

// ─────────────────────────────────────────────
// Config
// ─────────────────────────────────────────────

const USDA_API_URL = "https://api.nal.usda.gov/fdc/v1";
const USDA_API_KEY = process.env.USDA_API_KEY || "DEMO_KEY";
const OFF_API_URL = "https://world.openfoodfacts.org/cgi/search.pl";
const CACHE_DAYS = 7;

const DATA_DIR = join(homedir(), ".nutritionapis");
mkdirSync(DATA_DIR, { recursive: true });

// ─────────────────────────────────────────────
// Database
// ─────────────────────────────────────────────

const db = new Database(join(DATA_DIR, "nutrition.db"));
db.pragma("journal_mode = WAL");

db.exec(`
  CREATE TABLE IF NOT EXISTS foods (
    id TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    name TEXT NOT NULL,
    brand TEXT,
    calories REAL,
    protein REAL,
    carbs REAL,
    fat REAL,
    fiber REAL,
    sugar REAL,
    sodium REAL,
    cholesterol REAL,
    saturated_fat REAL,
    potassium REAL,
    calcium REAL,
    iron REAL,
    vitamin_a REAL,
    vitamin_c REAL,
    vitamin_d REAL,
    serving_size REAL,
    serving_unit TEXT,
    raw_json TEXT,
    cached_at TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS search_cache (
    query TEXT PRIMARY KEY,
    results TEXT NOT NULL,
    cached_at TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS favorites (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    food_id TEXT NOT NULL,
    name TEXT NOT NULL,
    portion_grams REAL DEFAULT 100,
    label TEXT,
    created_at TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS meal_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    date TEXT NOT NULL DEFAULT (date('now')),
    meal_type TEXT,
    food_id TEXT,
    food_name TEXT NOT NULL,
    portion_grams REAL NOT NULL,
    calories REAL,
    protein REAL,
    carbs REAL,
    fat REAL,
    fiber REAL,
    logged_at TEXT DEFAULT (datetime('now'))
  );

  CREATE INDEX IF NOT EXISTS idx_meal_log_date ON meal_log(date);
  CREATE INDEX IF NOT EXISTS idx_favorites_food ON favorites(food_id);
`);

// Prepared statements
const stmts = {
  getFood: db.prepare("SELECT * FROM foods WHERE id = ?"),
  upsertFood: db.prepare(`
    INSERT OR REPLACE INTO foods (id, source, name, brand, calories, protein, carbs, fat, fiber, sugar, sodium, cholesterol, saturated_fat, potassium, calcium, iron, vitamin_a, vitamin_c, vitamin_d, serving_size, serving_unit, raw_json, cached_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
  `),
  getSearchCache: db.prepare("SELECT results FROM search_cache WHERE query = ? AND cached_at > datetime('now', ?)"),
  setSearchCache: db.prepare("INSERT OR REPLACE INTO search_cache (query, results, cached_at) VALUES (?, ?, datetime('now'))"),
  addFavorite: db.prepare("INSERT INTO favorites (food_id, name, portion_grams, label) VALUES (?, ?, ?, ?)"),
  getFavorites: db.prepare("SELECT * FROM favorites ORDER BY created_at DESC"),
  removeFavorite: db.prepare("DELETE FROM favorites WHERE id = ?"),
  logMeal: db.prepare("INSERT INTO meal_log (date, meal_type, food_id, food_name, portion_grams, calories, protein, carbs, fat, fiber) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"),
  getDailyLog: db.prepare("SELECT * FROM meal_log WHERE date = ? ORDER BY logged_at"),
  getDailySummary: db.prepare(`
    SELECT
      COUNT(*) as items,
      ROUND(SUM(calories), 1) as total_calories,
      ROUND(SUM(protein), 1) as total_protein,
      ROUND(SUM(carbs), 1) as total_carbs,
      ROUND(SUM(fat), 1) as total_fat,
      ROUND(SUM(fiber), 1) as total_fiber
    FROM meal_log WHERE date = ?
  `),
  deleteMealEntry: db.prepare("DELETE FROM meal_log WHERE id = ?"),
};

// ─────────────────────────────────────────────
// Data Sources
// ─────────────────────────────────────────────

interface NutrientMap {
  calories?: number;
  protein?: number;
  carbs?: number;
  fat?: number;
  fiber?: number;
  sugar?: number;
  sodium?: number;
  cholesterol?: number;
  saturated_fat?: number;
  potassium?: number;
  calcium?: number;
  iron?: number;
  vitamin_a?: number;
  vitamin_c?: number;
  vitamin_d?: number;
}

interface FoodResult {
  id: string;
  source: string;
  name: string;
  brand?: string;
  nutrients: NutrientMap;
  serving_size?: number;
  serving_unit?: string;
}

// USDA nutrient ID mapping
const USDA_NUTRIENT_IDS: Record<number, keyof NutrientMap> = {
  1008: "calories",
  1003: "protein",
  1005: "carbs",
  1004: "fat",
  1079: "fiber",
  2000: "sugar",
  1093: "sodium",
  1253: "cholesterol",
  1258: "saturated_fat",
  1092: "potassium",
  1087: "calcium",
  1089: "iron",
  1106: "vitamin_a",
  1162: "vitamin_c",
  1114: "vitamin_d",
};

async function searchUSDA(query: string, limit: number = 5): Promise<FoodResult[]> {
  const url = `${USDA_API_URL}/foods/search?api_key=${USDA_API_KEY}&query=${encodeURIComponent(query)}&pageSize=${limit}&dataType=Foundation,SR Legacy`;

  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`USDA API error: ${resp.status}`);
  const data = await resp.json() as any;

  return (data.foods || []).map((food: any) => {
    const nutrients: NutrientMap = {};
    for (const n of food.foodNutrients || []) {
      const key = USDA_NUTRIENT_IDS[n.nutrientId];
      if (key) nutrients[key] = Math.round((n.value || 0) * 100) / 100;
    }
    return {
      id: `usda_${food.fdcId}`,
      source: "usda",
      name: food.description || food.lowercaseDescription || "Unknown",
      brand: food.brandOwner || undefined,
      nutrients,
      serving_size: 100,
      serving_unit: "g",
    };
  });
}

async function searchOFF(query: string, limit: number = 5): Promise<FoodResult[]> {
  const url = `${OFF_API_URL}?search_terms=${encodeURIComponent(query)}&search_simple=1&action=process&json=1&page_size=${limit}&fields=code,product_name,brands,nutriments`;

  try {
    const resp = await fetch(url, {
      headers: { "User-Agent": "NutritionAPIs/0.1 (contact@nutritionapis.com)" },
    });
    if (!resp.ok) return [];
    const data = await resp.json() as any;

    return (data.products || [])
      .filter((p: any) => p.product_name && p.nutriments)
      .map((p: any) => {
        const n = p.nutriments;
        return {
          id: `off_${p.code}`,
          source: "openfoodfacts",
          name: p.product_name,
          brand: p.brands || undefined,
          nutrients: {
            calories: n["energy-kcal_100g"],
            protein: n.proteins_100g,
            carbs: n.carbohydrates_100g,
            fat: n.fat_100g,
            fiber: n.fiber_100g,
            sugar: n.sugars_100g,
            sodium: n.sodium_100g ? n.sodium_100g * 1000 : undefined, // convert g to mg
            saturated_fat: n["saturated-fat_100g"],
          },
          serving_size: 100,
          serving_unit: "g",
        };
      });
  } catch {
    return []; // OFF can be flaky
  }
}

async function searchFoods(query: string, limit: number = 5, source: string = "all"): Promise<FoodResult[]> {
  // Check cache
  const cacheKey = `${query}:${limit}:${source}`;
  const cached = stmts.getSearchCache.get(cacheKey, `-${CACHE_DAYS} days`) as any;
  if (cached) return JSON.parse(cached.results);

  let results: FoodResult[] = [];

  if (source === "all" || source === "usda") {
    results.push(...await searchUSDA(query, limit));
  }
  if (source === "all" || source === "openfoodfacts") {
    results.push(...await searchOFF(query, limit));
  }

  // Cache foods individually
  for (const food of results) {
    cacheFood(food);
  }

  // Cache search results
  stmts.setSearchCache.run(cacheKey, JSON.stringify(results));

  return results.slice(0, limit);
}

function cacheFood(food: FoodResult): void {
  const n = food.nutrients;
  stmts.upsertFood.run(
    food.id, food.source, food.name, food.brand || null,
    n.calories ?? null, n.protein ?? null, n.carbs ?? null, n.fat ?? null,
    n.fiber ?? null, n.sugar ?? null, n.sodium ?? null, n.cholesterol ?? null,
    n.saturated_fat ?? null, n.potassium ?? null, n.calcium ?? null, n.iron ?? null,
    n.vitamin_a ?? null, n.vitamin_c ?? null, n.vitamin_d ?? null,
    food.serving_size ?? null, food.serving_unit ?? null,
    JSON.stringify(food)
  );
}

function getFoodFromCache(id: string): FoodResult | null {
  const row = stmts.getFood.get(id) as any;
  if (!row) return null;
  return {
    id: row.id,
    source: row.source,
    name: row.name,
    brand: row.brand,
    nutrients: {
      calories: row.calories,
      protein: row.protein,
      carbs: row.carbs,
      fat: row.fat,
      fiber: row.fiber,
      sugar: row.sugar,
      sodium: row.sodium,
      cholesterol: row.cholesterol,
      saturated_fat: row.saturated_fat,
      potassium: row.potassium,
      calcium: row.calcium,
      iron: row.iron,
      vitamin_a: row.vitamin_a,
      vitamin_c: row.vitamin_c,
      vitamin_d: row.vitamin_d,
    },
    serving_size: row.serving_size,
    serving_unit: row.serving_unit,
  };
}

// ─────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────

function scaleNutrients(nutrients: NutrientMap, portionGrams: number): NutrientMap {
  const factor = portionGrams / 100;
  const scaled: NutrientMap = {};
  for (const [key, val] of Object.entries(nutrients)) {
    if (val != null) {
      scaled[key as keyof NutrientMap] = Math.round(val * factor * 10) / 10;
    }
  }
  return scaled;
}

function formatNutrients(nutrients: NutrientMap, label?: string): string {
  const lines: string[] = [];
  if (label) lines.push(`**${label}**`);
  if (nutrients.calories != null) lines.push(`Calories: ${nutrients.calories} kcal`);
  if (nutrients.protein != null) lines.push(`Protein: ${nutrients.protein}g`);
  if (nutrients.carbs != null) lines.push(`Carbs: ${nutrients.carbs}g`);
  if (nutrients.fat != null) lines.push(`Fat: ${nutrients.fat}g`);
  if (nutrients.fiber != null) lines.push(`Fiber: ${nutrients.fiber}g`);
  if (nutrients.sugar != null) lines.push(`Sugar: ${nutrients.sugar}g`);
  if (nutrients.sodium != null) lines.push(`Sodium: ${nutrients.sodium}mg`);
  if (nutrients.cholesterol != null) lines.push(`Cholesterol: ${nutrients.cholesterol}mg`);
  if (nutrients.saturated_fat != null) lines.push(`Saturated Fat: ${nutrients.saturated_fat}g`);
  if (nutrients.potassium != null) lines.push(`Potassium: ${nutrients.potassium}mg`);
  if (nutrients.calcium != null) lines.push(`Calcium: ${nutrients.calcium}mg`);
  if (nutrients.iron != null) lines.push(`Iron: ${nutrients.iron}mg`);
  if (nutrients.vitamin_a != null) lines.push(`Vitamin A: ${nutrients.vitamin_a}mcg`);
  if (nutrients.vitamin_c != null) lines.push(`Vitamin C: ${nutrients.vitamin_c}mg`);
  if (nutrients.vitamin_d != null) lines.push(`Vitamin D: ${nutrients.vitamin_d}mcg`);
  return lines.join("\n");
}

function todayStr(): string {
  return new Date().toISOString().split("T")[0];
}

// ─────────────────────────────────────────────
// MCP Server
// ─────────────────────────────────────────────

const server = new McpServer({
  name: "nutritionapis",
  version: "0.1.0",
});

// --- Tool: search_food ---
server.tool(
  "search_food",
  "Search for foods and get nutrition data per 100g. Returns calories, protein, carbs, fat, fiber, and micronutrients from USDA FoodData Central and Open Food Facts.",
  {
    query: z.string().describe("Food to search for, e.g. 'chicken breast', 'banana', 'greek yogurt'"),
    limit: z.number().min(1).max(20).default(5).describe("Max results to return"),
    source: z.enum(["all", "usda", "openfoodfacts"]).default("all").describe("Data source to search"),
  },
  async ({ query, limit, source }) => {
    const results = await searchFoods(query, limit, source);

    if (results.length === 0) {
      return { content: [{ type: "text" as const, text: `No results found for "${query}".` }] };
    }

    const lines = results.map((food, i) => {
      const n = food.nutrients;
      const brand = food.brand ? ` (${food.brand})` : "";
      return [
        `**${i + 1}. ${food.name}${brand}**`,
        `ID: \`${food.id}\` | Source: ${food.source} | Per 100g`,
        formatNutrients(n),
        "",
      ].join("\n");
    });

    return {
      content: [{
        type: "text" as const,
        text: `Found ${results.length} results for "${query}":\n\n${lines.join("\n")}`,
      }],
    };
  }
);

// --- Tool: get_food ---
server.tool(
  "get_food",
  "Get detailed nutrition for a specific food by its ID (from search results). Returns full micronutrient profile.",
  {
    food_id: z.string().describe("Food ID from search results, e.g. 'usda_171287'"),
    portion_grams: z.number().positive().default(100).describe("Portion size in grams to calculate for"),
  },
  async ({ food_id, portion_grams }) => {
    let food = getFoodFromCache(food_id);

    if (!food) {
      // Try to fetch from USDA if it's a USDA ID
      if (food_id.startsWith("usda_")) {
        const fdcId = food_id.replace("usda_", "");
        const resp = await fetch(`${USDA_API_URL}/food/${fdcId}?api_key=${USDA_API_KEY}`);
        if (resp.ok) {
          const data = await resp.json() as any;
          const nutrients: NutrientMap = {};
          for (const n of data.foodNutrients || []) {
            const nid = n.nutrient?.id || n.nutrientId;
            const key = USDA_NUTRIENT_IDS[nid];
            if (key) nutrients[key] = Math.round((n.amount || n.value || 0) * 100) / 100;
          }
          food = {
            id: food_id,
            source: "usda",
            name: data.description,
            nutrients,
            serving_size: 100,
            serving_unit: "g",
          };
          cacheFood(food);
        }
      }
    }

    if (!food) {
      return { content: [{ type: "text" as const, text: `Food not found: ${food_id}. Use search_food first.` }] };
    }

    const scaled = portion_grams !== 100 ? scaleNutrients(food.nutrients, portion_grams) : food.nutrients;
    const brand = food.brand ? ` (${food.brand})` : "";

    return {
      content: [{
        type: "text" as const,
        text: [
          `**${food.name}${brand}**`,
          `Source: ${food.source} | ID: \`${food.id}\``,
          `Portion: ${portion_grams}g`,
          "",
          formatNutrients(scaled),
        ].join("\n"),
      }],
    };
  }
);

// --- Tool: calculate_meal ---
server.tool(
  "calculate_meal",
  "Calculate total nutrition for a meal with multiple food items and portions. Pass an array of foods with their portion sizes.",
  {
    items: z.array(z.object({
      food_id: z.string().describe("Food ID from search results"),
      portion_grams: z.number().positive().describe("Portion size in grams"),
      label: z.string().optional().describe("Optional label like '2 eggs' or '1 cup rice'"),
    })).min(1).describe("List of food items in the meal"),
    meal_name: z.string().optional().describe("Optional name for this meal, e.g. 'Lunch'"),
  },
  async ({ items, meal_name }) => {
    const totals: NutrientMap = {
      calories: 0, protein: 0, carbs: 0, fat: 0, fiber: 0,
      sugar: 0, sodium: 0, cholesterol: 0, saturated_fat: 0,
    };
    const breakdown: string[] = [];

    for (const item of items) {
      const food = getFoodFromCache(item.food_id);
      if (!food) {
        breakdown.push(`- ${item.food_id}: NOT FOUND (use search_food first)`);
        continue;
      }

      const scaled = scaleNutrients(food.nutrients, item.portion_grams);
      const label = item.label || food.name;

      breakdown.push(`**${label}** (${item.portion_grams}g)`);
      breakdown.push(`  ${scaled.calories || 0} kcal | P: ${scaled.protein || 0}g | C: ${scaled.carbs || 0}g | F: ${scaled.fat || 0}g`);

      for (const [key, val] of Object.entries(scaled)) {
        if (val != null && key in totals) {
          (totals as any)[key] = ((totals as any)[key] || 0) + val;
        }
      }
    }

    // Round totals
    for (const key of Object.keys(totals)) {
      if ((totals as any)[key] != null) {
        (totals as any)[key] = Math.round((totals as any)[key] * 10) / 10;
      }
    }

    const title = meal_name ? `Meal: ${meal_name}` : "Meal Calculation";

    return {
      content: [{
        type: "text" as const,
        text: [
          `## ${title}`,
          "",
          "### Items",
          ...breakdown,
          "",
          "### Totals",
          formatNutrients(totals),
        ].join("\n"),
      }],
    };
  }
);

// --- Tool: log_meal ---
server.tool(
  "log_meal",
  "Log a food or meal to the daily intake tracker. Use after searching/calculating to track what was actually eaten.",
  {
    items: z.array(z.object({
      food_id: z.string().optional().describe("Food ID (optional if providing name + macros directly)"),
      name: z.string().describe("What was eaten, e.g. '3 scrambled eggs'"),
      portion_grams: z.number().positive().describe("Portion in grams"),
      calories: z.number().optional().describe("Override calories (if not using food_id lookup)"),
      protein: z.number().optional().describe("Override protein grams"),
      carbs: z.number().optional().describe("Override carbs grams"),
      fat: z.number().optional().describe("Override fat grams"),
      fiber: z.number().optional().describe("Override fiber grams"),
    })).min(1),
    meal_type: z.enum(["breakfast", "lunch", "dinner", "snack"]).optional().describe("Meal category"),
    date: z.string().optional().describe("Date in YYYY-MM-DD format, defaults to today"),
  },
  async ({ items, meal_type, date }) => {
    const logDate = date || todayStr();
    const logged: string[] = [];

    for (const item of items) {
      let cal = item.calories, pro = item.protein, carb = item.carbs, f = item.fat, fib = item.fiber;

      // If food_id provided, look up and scale
      if (item.food_id) {
        const food = getFoodFromCache(item.food_id);
        if (food) {
          const scaled = scaleNutrients(food.nutrients, item.portion_grams);
          cal = cal ?? scaled.calories;
          pro = pro ?? scaled.protein;
          carb = carb ?? scaled.carbs;
          f = f ?? scaled.fat;
          fib = fib ?? scaled.fiber;
        }
      }

      stmts.logMeal.run(logDate, meal_type || null, item.food_id || null, item.name, item.portion_grams, cal ?? null, pro ?? null, carb ?? null, f ?? null, fib ?? null);
      logged.push(`- ${item.name} (${item.portion_grams}g): ${cal || "??"} kcal, ${pro || "??"}g protein`);
    }

    // Get updated daily totals
    const summary = stmts.getDailySummary.get(logDate) as any;

    return {
      content: [{
        type: "text" as const,
        text: [
          `Logged ${items.length} item(s) for ${logDate}${meal_type ? ` (${meal_type})` : ""}:`,
          ...logged,
          "",
          `**Daily totals:** ${summary.total_calories || 0} kcal | P: ${summary.total_protein || 0}g | C: ${summary.total_carbs || 0}g | F: ${summary.total_fat || 0}g | Fiber: ${summary.total_fiber || 0}g (${summary.items} items)`,
        ].join("\n"),
      }],
    };
  }
);

// --- Tool: daily_summary ---
server.tool(
  "daily_summary",
  "Get nutrition summary for a day — total calories, macros, and list of everything logged.",
  {
    date: z.string().optional().describe("Date in YYYY-MM-DD format, defaults to today"),
  },
  async ({ date }) => {
    const queryDate = date || todayStr();
    const entries = stmts.getDailyLog.all(queryDate) as any[];
    const summary = stmts.getDailySummary.get(queryDate) as any;

    if (!entries.length) {
      return { content: [{ type: "text" as const, text: `No meals logged for ${queryDate}.` }] };
    }

    const lines = entries.map((e: any) => {
      const meal = e.meal_type ? `[${e.meal_type}] ` : "";
      return `- ${meal}**${e.food_name}** (${e.portion_grams}g): ${e.calories || "??"} kcal | P: ${e.protein || 0}g | C: ${e.carbs || 0}g | F: ${e.fat || 0}g`;
    });

    return {
      content: [{
        type: "text" as const,
        text: [
          `## Daily Summary: ${queryDate}`,
          "",
          ...lines,
          "",
          "---",
          `**Totals:** ${summary.total_calories || 0} kcal | Protein: ${summary.total_protein || 0}g | Carbs: ${summary.total_carbs || 0}g | Fat: ${summary.total_fat || 0}g | Fiber: ${summary.total_fiber || 0}g`,
          `Items logged: ${summary.items}`,
        ].join("\n"),
      }],
    };
  }
);

// --- Tool: save_favorite ---
server.tool(
  "save_favorite",
  "Save a food as a favorite with a default portion size for quick logging later.",
  {
    food_id: z.string().describe("Food ID from search results"),
    portion_grams: z.number().positive().default(100).describe("Default portion size in grams"),
    label: z.string().optional().describe("Custom label, e.g. 'My morning eggs (3 large)'"),
  },
  async ({ food_id, portion_grams, label }) => {
    const food = getFoodFromCache(food_id);
    if (!food) {
      return { content: [{ type: "text" as const, text: `Food not found: ${food_id}. Use search_food first.` }] };
    }

    const name = label || food.name;
    stmts.addFavorite.run(food_id, name, portion_grams, label || null);

    const scaled = scaleNutrients(food.nutrients, portion_grams);
    return {
      content: [{
        type: "text" as const,
        text: `Saved favorite: **${name}** (${portion_grams}g)\n${scaled.calories || 0} kcal | P: ${scaled.protein || 0}g | C: ${scaled.carbs || 0}g | F: ${scaled.fat || 0}g`,
      }],
    };
  }
);

// --- Tool: list_favorites ---
server.tool(
  "list_favorites",
  "List all saved favorite foods with their default portions and nutrition.",
  {},
  async () => {
    const favs = stmts.getFavorites.all() as any[];
    if (!favs.length) {
      return { content: [{ type: "text" as const, text: "No favorites saved yet. Use save_favorite to add some." }] };
    }

    const lines = favs.map((f: any) => {
      const food = getFoodFromCache(f.food_id);
      if (!food) return `- **${f.name}** (${f.portion_grams}g) — ID: ${f.food_id} [cached data expired]`;

      const scaled = scaleNutrients(food.nutrients, f.portion_grams);
      return `- **${f.name}** (${f.portion_grams}g): ${scaled.calories || 0} kcal | P: ${scaled.protein || 0}g | C: ${scaled.carbs || 0}g | F: ${scaled.fat || 0}g — fav_id: ${f.id}`;
    });

    return {
      content: [{
        type: "text" as const,
        text: `## Favorites\n\n${lines.join("\n")}`,
      }],
    };
  }
);

// --- Tool: remove_favorite ---
server.tool(
  "remove_favorite",
  "Remove a food from favorites by its favorite ID.",
  {
    favorite_id: z.number().describe("Favorite ID from list_favorites"),
  },
  async ({ favorite_id }) => {
    const result = stmts.removeFavorite.run(favorite_id);
    if (result.changes === 0) {
      return { content: [{ type: "text" as const, text: `No favorite found with ID ${favorite_id}.` }] };
    }
    return { content: [{ type: "text" as const, text: `Removed favorite #${favorite_id}.` }] };
  }
);

// --- Tool: compare_foods ---
server.tool(
  "compare_foods",
  "Compare nutrition between two or more foods side by side. Useful for choosing between similar options.",
  {
    food_ids: z.array(z.string()).min(2).max(5).describe("Food IDs to compare"),
    portion_grams: z.number().positive().default(100).describe("Portion size for comparison (same for all)"),
  },
  async ({ food_ids, portion_grams }) => {
    const foods: { name: string; nutrients: NutrientMap }[] = [];

    for (const id of food_ids) {
      const food = getFoodFromCache(id);
      if (!food) {
        return { content: [{ type: "text" as const, text: `Food not found: ${id}. Use search_food first.` }] };
      }
      foods.push({
        name: food.name,
        nutrients: scaleNutrients(food.nutrients, portion_grams),
      });
    }

    const metrics: (keyof NutrientMap)[] = ["calories", "protein", "carbs", "fat", "fiber", "sugar", "sodium"];
    const units: Record<string, string> = {
      calories: "kcal", protein: "g", carbs: "g", fat: "g", fiber: "g", sugar: "g", sodium: "mg",
    };

    // Build comparison table
    const header = `| Nutrient | ${foods.map(f => f.name.slice(0, 25)).join(" | ")} |`;
    const sep = `|----------|${foods.map(() => "--------").join("|")}|`;
    const rows = metrics.map(m => {
      const vals = foods.map(f => `${f.nutrients[m] ?? "—"} ${units[m]}`);
      return `| ${m.charAt(0).toUpperCase() + m.slice(1)} | ${vals.join(" | ")} |`;
    });

    return {
      content: [{
        type: "text" as const,
        text: [
          `## Food Comparison (per ${portion_grams}g)`,
          "",
          header,
          sep,
          ...rows,
        ].join("\n"),
      }],
    };
  }
);

// --- Tool: delete_meal_entry ---
server.tool(
  "delete_meal_entry",
  "Delete a specific entry from the daily meal log by its ID.",
  {
    entry_id: z.number().describe("Meal log entry ID from daily_summary"),
  },
  async ({ entry_id }) => {
    const result = stmts.deleteMealEntry.run(entry_id);
    if (result.changes === 0) {
      return { content: [{ type: "text" as const, text: `No meal entry found with ID ${entry_id}.` }] };
    }
    return { content: [{ type: "text" as const, text: `Deleted meal entry #${entry_id}.` }] };
  }
);

// ─────────────────────────────────────────────
// Start
// ─────────────────────────────────────────────

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
