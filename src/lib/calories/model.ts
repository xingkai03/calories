import { DAILY_PROTEIN_GRAMS } from './nutrition.ts';

export type Unit = 'g' | 'ml' | 'piece';
export type FoodState = 'Raw' | 'Cooked' | 'As served';
export interface Macros { carbs: number; protein: number; fat: number; fiber: number; calories: number }
/** pieceWeight is the weight (g) or volume (ml) of one piece, so a gram or millilitre food can also be logged by the piece. */
/** What the food costs: kronor (SEK) for a quantity in the food's unit, or a count of pieces when pieces is true
 * (only on a gram or millilitre food with a piece weight). */
export interface FoodPrice { kronor: number; quantity: number; pieces?: true }
/** A cooked food has a raw state too. Its nutrition, piece weight and unit describe the cooked state;
 * cookedRatio is the cooked weight divided by the raw weight (1 until changed), and price is always for the raw state. */
export interface Food extends Macros { id: string; name: string; baseQuantity: number; unit: Unit; state: FoodState; cookedRatio?: number; pieceWeight?: number; price?: FoodPrice }
/** quantity is always in unit; pieces records how many pieces it was when logged by the piece.
 * bankPortion records the food-bank portion an entry was eaten from, so removing it returns it to the bank. */
export interface Entry extends Macros { id: string; date: string; meal: string; foodId: string; foodName: string; quantity: number; unit: Unit; state: FoodState; pieces?: number; source?: 'manual'; bankPortion?: BankOrigin }
export interface BankOrigin { id: string; name: string }
export type BankItem = Omit<Entry, 'date' | 'meal' | 'source' | 'bankPortion'>;
/** A food-bank item kept by weight: its items are the whole batch, and eating takes grams from what is left. */
export interface BankWeight { total: number; left: number }
/** weight is absent for a ready-made portion, eaten whole; present for a batch kept by weight. */
export interface BankPortion { id: string; name: string; items: BankItem[]; weight?: BankWeight }
export interface ManualMealInput { id: string; date: string; meal: string; name: string; carbs: number; protein: number; fat: number; fiber: number }
/** activeEstimate is the user's guess at today's full-day active calories; it only counts while that day is in progress. */
export interface DaySettings { burned: number; deficit: number; protein: number; burnedSource?: 'manual' | 'garmin'; activeEstimate?: number }
/** How the food library and pickers choose and order foods. A window of 0 means all time. */
export type FoodSort = 'frequent' | 'recent' | 'name';
export const FOOD_WINDOWS = [7, 14, 30, 90, 0] as const;
export type FoodWindow = (typeof FOOD_WINDOWS)[number];
export const FOOD_SORTS: readonly FoodSort[] = ['frequent', 'recent', 'name'];
export interface FoodListPreferences { window: FoodWindow; sort: FoodSort }
export const DEFAULT_FOOD_LIST: FoodListPreferences = { window: 7, sort: 'frequent' };
/** The display language; absent means the device's own choice (English by default). */
export const LANGUAGE_CODES = ['en', 'zh-CN', 'de', 'sv'] as const;
export type LanguageCode = (typeof LANGUAGE_CODES)[number];
export interface Preferences { foodList: FoodListPreferences; language?: LanguageCode }
/** Preferences are optional so journals saved before they existed stay byte-for-byte identical.
 * carryResets lists the days, oldest first, on which the running calorie balance was reset to 0. */
export interface TrackerData { version: 2; foods: Food[]; entries: Entry[]; foodBank: BankPortion[]; days: Record<string, DaySettings>; defaults: DaySettings; preferences?: Preferences; carryResets?: string[] }

/** This journal uses 4/4/9; fibre is tracked separately and excluded by preference.
 * Keep full precision for portion calculations; round only when displaying. */
export function energyFromMacros(macros: Pick<Macros, 'protein' | 'carbs' | 'fat' | 'fiber'>): number {
  return 4 * macros.protein + 4 * macros.carbs + 9 * macros.fat;
}

export function emptyData(): TrackerData {
  return { version: 2, foods: [], entries: [], foodBank: [], days: {}, defaults: { burned: 0, deficit: 500, protein: DAILY_PROTEIN_GRAMS } };
}

/** An untouched day starts with Garmin; recorded days and explicit day overrides stay intact. */
export function settingsForDay(data: TrackerData, date: string, hasEntries?: boolean): DaySettings {
  if (data.days[date]) return data.days[date];
  if (hasEntries ?? data.entries.some(entry => entry.date === date)) return data.defaults;
  return { ...data.defaults, burned: 0, burnedSource: 'garmin' };
}

export function todayISO(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

/** Calendar arithmetic on YYYY-MM-DD dates. Built from numbers rather than by parsing a string,
 * since the running balance calls this many times per logged day. */
export function addDays(date: string, offset: number): string {
  const d = new Date(0);
  d.setUTCFullYear(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10)) + offset);
  const year = d.getUTCFullYear();
  if (year < 0 || year > 9999) return d.toISOString().slice(0, 10);
  return `${String(year).padStart(4, '0')}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

export function macrosForFood(food: Food, quantity: number): Macros {
  const ratio = quantity / food.baseQuantity;
  return { carbs: food.carbs * ratio, protein: food.protein * ratio, fat: food.fat * ratio, fiber: food.fiber * ratio, calories: food.calories * ratio };
}

/** Cooked foods are the ones with two states, cooked and raw. */
export function hasRawState(food: Pick<Food, 'state'>): boolean { return food.state === 'Cooked'; }

/** The food as it is in one of its states. The raw state of a cooked food has the nutrition of the raw
 * weight that cooks into the cooked amount: per gram raw it holds cookedRatio times the cooked values. */
export function foodInState(food: Food, wanted: FoodState): Food {
  if (wanted === food.state) return food;
  if (wanted !== 'Raw' || !hasRawState(food)) throw new Error(`${food.name} has no ${wanted.toLowerCase()} state.`);
  const ratio = food.cookedRatio ?? 1;
  const { cookedRatio: _ratio, pieceWeight, ...rest } = food;
  return { ...rest, state: 'Raw', carbs: food.carbs * ratio, protein: food.protein * ratio, fat: food.fat * ratio, fiber: food.fiber * ratio, calories: food.calories * ratio, ...(pieceWeight !== undefined ? { pieceWeight: pieceWeight / ratio } : {}) };
}

/** A food logged by the piece needs a piece weight in grams or millilitres. */
export function canLogPieces(food: Pick<Food, 'unit' | 'pieceWeight'>): boolean {
  return food.unit !== 'piece' && food.pieceWeight !== undefined && food.pieceWeight > 0;
}

/** The logged amount in the food's own unit, from either a count of pieces or a weight. */
export function quantityFromPieces(food: Pick<Food, 'pieceWeight'>, pieces: number): number {
  return pieces * (food.pieceWeight ?? 0);
}

export function dayTotals(entries: Entry[]): Macros {
  return entries.reduce((total, item) => ({ carbs: total.carbs + item.carbs, protein: total.protein + item.protein, fat: total.fat + item.fat, fiber: total.fiber + item.fiber, calories: total.calories + item.calories }), { carbs: 0, protein: 0, fat: 0, fiber: 0, calories: 0 });
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('The backup contains an invalid record.');
  return value as Record<string, unknown>;
}
function number(value: unknown, label: string, positive = false): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1e8 || (positive && value === 0)) throw new Error(`Invalid ${label}: enter a finite ${positive ? 'positive' : 'non-negative'} number.`);
  return value;
}
function text(value: unknown, label: string, max = 200): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error(`Invalid ${label}.`);
  return value;
}
function unit(value: unknown): Unit {
  if (value !== 'g' && value !== 'ml' && value !== 'piece') throw new Error('Invalid food unit.');
  return value;
}
function state(value: unknown): FoodState {
  if (value !== 'Raw' && value !== 'Cooked' && value !== 'As served') throw new Error('Invalid food state.');
  return value;
}
/** Every cooked food has a raw state; one saved before the ratio existed starts at 1 (cooked weight = raw weight). */
function cookedRatio(value: unknown, foodState: FoodState): { cookedRatio?: number } {
  if (foodState !== 'Cooked') {
    if (value !== undefined) throw new Error('Invalid cooked/raw weight ratio: only a cooked food has one.');
    return {};
  }
  return { cookedRatio: value === undefined ? 1 : number(value, 'cooked/raw weight ratio', true) };
}
function pieceWeight(value: unknown, foodUnit: Unit): { pieceWeight?: number } {
  if (value === undefined) return {};
  if (foodUnit === 'piece') throw new Error('Invalid piece weight: a food counted in pieces has no piece weight.');
  return { pieceWeight: number(value, 'piece weight', true) };
}
function price(value: unknown, food: Pick<Food, 'unit' | 'pieceWeight'>): { price?: FoodPrice } {
  if (value === undefined) return {};
  const v = record(value);
  if (v.pieces !== undefined && v.pieces !== true) throw new Error('Invalid food price.');
  if (v.pieces && !canLogPieces(food)) throw new Error('Invalid food price: a price per piece needs a piece weight.');
  return { price: { kronor: number(v.kronor, 'food price'), quantity: number(v.quantity, 'food price quantity', true), ...(v.pieces ? { pieces: true as const } : {}) } };
}
function pieces(value: unknown, entryUnit: Unit): { pieces?: number } {
  if (value === undefined) return {};
  if (entryUnit === 'piece') throw new Error('Invalid piece count: the quantity is already in pieces.');
  return { pieces: number(value, 'piece count', true) };
}
/** A real calendar date in YYYY-MM-DD form. Checked arithmetically: this runs for every entry on each save. */
export function isCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const year = Number(value.slice(0, 4)), month = Number(value.slice(5, 7)), day = Number(value.slice(8, 10));
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  return month >= 1 && month <= 12 && day >= 1 && day <= [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
}
function bankOrigin(value: unknown): { bankPortion?: BankOrigin } {
  if (value === undefined) return {};
  const origin = record(value);
  return { bankPortion: { id: text(origin.id, 'food-bank portion ID'), name: text(origin.name, 'food-bank portion name') } };
}

function bankWeight(value: unknown): { weight?: BankWeight } {
  if (value === undefined) return {};
  const weight = record(value);
  const total = number(weight.total, 'food-bank total weight', true), left = number(weight.left, 'food-bank weight left', true);
  if (left > total) throw new Error('Invalid food-bank weight: more is left than was stored.');
  return { weight: { total, left } };
}

function date(value: unknown): string {
  const s = text(value, 'date', 10);
  if (!isCalendarDate(s)) throw new Error('Invalid date.');
  return s;
}
function macros(value: Record<string, unknown>): Macros {
  return { carbs: number(value.carbs, 'carbs'), protein: number(value.protein, 'protein'), fat: number(value.fat, 'fat'), fiber: number(value.fiber, 'fiber'), calories: number(value.calories, 'calories') };
}
function settings(raw: unknown): DaySettings {
  const v = record(raw);
  if (v.burnedSource !== undefined && v.burnedSource !== 'manual' && v.burnedSource !== 'garmin') throw new Error('Invalid calories burned source.');
  number(v.protein, 'protein target'); // Validate legacy backups before applying the fixed target.
  return { burned: number(v.burned, 'calories burned'), deficit: number(v.deficit, 'deficit target'), protein: DAILY_PROTEIN_GRAMS, ...(v.burnedSource !== undefined ? { burnedSource: v.burnedSource } : {}), ...(v.activeEstimate !== undefined ? { activeEstimate: number(v.activeEstimate, 'active calories estimate') } : {}) };
}

function preferences(raw: unknown): Preferences {
  const foodList = record(record(raw).foodList);
  if (!FOOD_WINDOWS.includes(foodList.window as FoodWindow) || !FOOD_SORTS.includes(foodList.sort as FoodSort)) throw new Error('Invalid food list settings.');
  const language = record(raw).language;
  if (language !== undefined && !LANGUAGE_CODES.includes(language as LanguageCode)) throw new Error('Invalid language setting.');
  return { foodList: { window: foodList.window as FoodWindow, sort: foodList.sort as FoodSort }, ...(language !== undefined ? { language: language as LanguageCode } : {}) };
}
export function foodListPreferences(data: TrackerData): FoodListPreferences { return data.preferences?.foodList ?? DEFAULT_FOOD_LIST; }
function carryResets(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length > 1000) throw new Error('Invalid carry resets.');
  const dates = Array.from(raw as unknown[]).map(date);
  if (dates.some((day, index) => index > 0 && day <= dates[index - 1])) throw new Error('Invalid carry resets.');
  return dates;
}

/** Nutrition is the total for the eaten meal; no food-library record or portion scaling. */
export function manualMealEntry(input: ManualMealInput): Entry {
  const id = text(input.id, 'entry ID');
  const nutrients = {
    protein: number(input.protein, 'protein'), carbs: number(input.carbs, 'carbs'),
    fat: number(input.fat, 'fat'), fiber: number(input.fiber, 'fiber'),
  };
  return {
    id, date: date(input.date), meal: text(input.meal, 'meal').trim(),
    foodId: text(`manual:${id}`, 'food ID'), foodName: text(input.name, 'meal description').trim(),
    quantity: 1, unit: 'piece', state: 'As served', source: 'manual',
    ...nutrients, calories: number(energyFromMacros(nutrients), 'calculated calories'),
  };
}

/** Strict validation for imported and remotely loaded data. No silent data loss. */
export function normalizeData(raw: unknown): TrackerData {
  const v = record(raw);
  if ((v.version !== 1 && v.version !== 2) || !Array.isArray(v.foods) || !Array.isArray(v.entries) || v.foods.length > 10000 || v.entries.length > 100000 || (v.version === 2 && (!Array.isArray(v.foodBank) || v.foodBank.length > 10000))) throw new Error('This is not a supported Calories backup.');
  const foods: Food[] = Array.from(v.foods).map(rawFood => {
    const f = record(rawFood);
    const nutrients = macros(f);
    const foodUnit = unit(f.unit);
    const weight = pieceWeight(f.pieceWeight, foodUnit);
    const foodState = state(f.state);
    return { id: text(f.id, 'food ID'), name: text(f.name, 'food name'), baseQuantity: number(f.baseQuantity, 'base quantity', true), unit: foodUnit, state: foodState, ...cookedRatio(f.cookedRatio, foodState), ...weight, ...price(f.price, { unit: foodUnit, ...weight }), ...nutrients, calories: number(energyFromMacros(nutrients), 'calculated calories') };
  });
  const entries: Entry[] = Array.from(v.entries).map(rawEntry => {
    const e = record(rawEntry);
    if (e.source !== undefined && e.source !== 'manual') throw new Error('Invalid entry source.');
    const id = text(e.id, 'entry ID');
    const foodId = text(e.foodId, 'food ID');
    // Older open tabs omit new metadata on save; the canonical identity preserves manual editing.
    const manual = e.source === 'manual' || foodId === `manual:${id}`;
    const entryUnit = unit(e.unit);
    return { id, date: date(e.date), meal: text(e.meal, 'meal'), foodId, foodName: text(e.foodName, 'food name'), quantity: number(e.quantity, 'quantity', true), unit: entryUnit, state: state(e.state), ...pieces(e.pieces, entryUnit), ...macros(e), ...(manual ? { source: 'manual' as const } : {}), ...bankOrigin(e.bankPortion) };
  });
  if (new Set(foods.map(f => f.id)).size !== foods.length || new Set(entries.map(e => e.id)).size !== entries.length) throw new Error('The backup contains duplicate IDs.');
  const itemIds = new Set(entries.map(entry => entry.id));
  const portionIds = new Set<string>();
  const foodBank: BankPortion[] = v.version === 1 ? [] : Array.from(v.foodBank as unknown[]).map(rawPortion => {
    const portion = record(rawPortion);
    const id = text(portion.id, 'food-bank portion ID');
    if (portionIds.has(id)) throw new Error('The backup contains duplicate IDs.');
    portionIds.add(id);
    if (!Array.isArray(portion.items) || portion.items.length < 1 || portion.items.length > 50) throw new Error('A food-bank portion must contain 1 to 50 ingredients.');
    const items: BankItem[] = Array.from(portion.items).map(rawItem => {
      const item = record(rawItem);
      if (item.date !== undefined || item.meal !== undefined || item.source !== undefined || item.bankPortion !== undefined) throw new Error('Invalid food-bank ingredient metadata.');
      const itemId = text(item.id, 'food-bank ingredient ID');
      if (itemIds.has(itemId)) throw new Error('The backup contains duplicate IDs.');
      itemIds.add(itemId);
      const itemUnit = unit(item.unit);
      return { id: itemId, foodId: text(item.foodId, 'food ID'), foodName: text(item.foodName, 'food name'), quantity: number(item.quantity, 'quantity', true), unit: itemUnit, state: state(item.state), ...pieces(item.pieces, itemUnit), ...macros(item) };
    });
    return { id, name: text(portion.name, 'food-bank portion name'), items, ...bankWeight(portion.weight) };
  });
  const days: Record<string, DaySettings> = {};
  for (const [key, value] of Object.entries(record(v.days))) days[date(key)] = settings(value);
  return { version: 2, foods, entries, foodBank, days, defaults: settings(v.defaults), ...(v.preferences !== undefined ? { preferences: preferences(v.preferences) } : {}), ...(v.carryResets !== undefined ? { carryResets: carryResets(v.carryResets) } : {}) };
}
