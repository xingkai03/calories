import { lazy, Suspense, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { emptyData, isCalendarDate, foodListPreferences, settingsForDay, todayISO, type Entry, type Food, type FoodListPreferences, type TrackerData, type BankPortion } from '../../lib/calories/model';
import { createClient, isRecoverableNetworkError, type JournalSnapshot } from '../../lib/calories/client';
import { effectiveBurned, emptyGarminSnapshot, type GarminSnapshot } from '../../lib/calories/garmin';
import { DAILY_PROTEIN_GRAMS } from '../../lib/calories/nutrition';
import { calorieLedger, carryBefore, canResetCarry, carryResetUsed, nextCarryReset, resetCarry } from '../../lib/calories/budget';
import { rankFoods } from '../../lib/calories/food-order';
import { FoodBankView, FoodBankEditor, FoodBankConsume } from './FoodBank';
import { addPreparedPortions, consumeFoodBankPortion, removeJournalEntry } from '../../lib/calories/food-bank';
import { FormDraftProvider, useFormDrafts, clearFormDrafts } from './FormDrafts';
import type { FormDraftSummary } from '../../lib/calories/form-drafts';
import { assertCurrentRecord } from '../../lib/calories/draft-conflicts';
import { createUndoAction, undoAction, type UndoAction, type UndoKind } from '../../lib/calories/undo';
import UndoNotice from './UndoNotice';
import JournalView from './JournalView';
import FoodsView from './FoodsView';
import SummaryView from './SummaryView';
import { applyCaloriesUpdate, CALORIES_UPDATE_EVENT } from '../../lib/calories/offline-shell';
import { Icon, ModalHeader, number, errorMessage, downloadFile, newId } from './ui';
import { t, getLanguage, setLanguage, storedLanguage, storeLanguage, translateMessage, LANGUAGES, LANGUAGE_NAMES, type Language } from '../../lib/calories/i18n';
import './calories.css';
import './offline.css';

const loadModals = () => import('./CaloriesModals');
const EntryEditor = lazy(() => loadModals().then(m => ({ default: m.EntryEditor })));
const FoodEditor = lazy(() => loadModals().then(m => ({ default: m.FoodEditor })));
const TargetsEditor = lazy(() => loadModals().then(m => ({ default: m.TargetsEditor })));
const GarminConnection = lazy(() => loadModals().then(m => ({ default: m.GarminConnection })));
const TransferDialog = lazy(() => loadModals().then(m => ({ default: m.TransferDialog })));
const FoodDetails = lazy(() => import('./FoodDetails'));
const ProteinCost = lazy(() => import('./ProteinCost'));
const NO_ENTRIES: Entry[] = [];

type View = 'journal' | 'foods' | 'bank' | 'summary';
const VIEWS: readonly View[] = ['journal', 'foods', 'bank', 'summary'];
// Links saved before History and Trends became one Summary tab still land there.
const LEGACY_VIEWS: Record<string, View> = { history: 'summary', trends: 'summary' };

/** View and date live in the URL, so Back, reload and shared links land on the same screen. */
function locationState(): { view: View; date: string | null } {
  if (typeof window === 'undefined') return { view: 'journal', date: null };
  const params = new URLSearchParams(window.location.search);
  const rawView = params.get('view');
  const view = rawView ? LEGACY_VIEWS[rawView] ?? rawView as View : null;
  const date = params.get('date');
  return { view: view && VIEWS.includes(view) ? view : 'journal', date: date && isCalendarDate(date) ? date : null };
}
function urlFor(view: View, date: string, currentDay: string): string {
  const params = new URLSearchParams();
  if (view !== 'journal') params.set('view', view);
  if (date !== currentDay) params.set('date', date);
  const query = params.toString();
  return `${window.location.pathname}${query ? `?${query}` : ''}`;
}
type Phase = 'loading' | 'setup' | 'login' | 'ready';
type SaveState = 'saved' | 'pending' | 'saving' | 'device' | 'offline' | 'error';
export type ModalState = { type: 'entry'; entry?: Entry; foodId?: string; meal?: string } | { type: 'food'; food?: Food; returnToLog?: boolean } | { type: 'targets' } | { type: 'transfer' } | { type: 'garmin' } | { type: 'bank-prepare' } | { type: 'bank-consume'; portion: BankPortion } | { type: 'food-details'; food: Food } | { type: 'protein-cost' } | { type: 'settings' } | null;


export default function CaloriesApp({ clientOverride }: { clientOverride?: ReturnType<typeof createClient> } = {}) {
  const [client] = useState(() => clientOverride ?? createClient());
  const [phase, setPhase] = useState<Phase>('loading');
  const [data, setData] = useState<TrackerData>(emptyData);
  const dataRef = useRef(data);
  const [view, setView] = useState<View>(() => locationState().view);
  const [date, setDate] = useState(() => locationState().date ?? todayISO());
  const [currentDay, setCurrentDay] = useState(todayISO);
  const [modal, setModal] = useState<ModalState>(null);
  const modalRef = useRef(modal);
  modalRef.current = modal;
  const [email, setEmail] = useState(client.getEmail());
  const [password, setPassword] = useState('');
  const [remember, setRemember] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [saveState, setSaveState] = useState<SaveState>('saved');
  const [saveError, setSaveError] = useState('');
  const [offline, setOffline] = useState(false);
  const [journalScope, setJournalScope] = useState<string | null>(null);
  const [recoveryNotice, setRecoveryNotice] = useState('');
  const [undoNotice, setUndoNotice] = useState<{ action: UndoAction; message: string; scope: string } | null>(null);
  const [garmin, setGarmin] = useState<GarminSnapshot>(emptyGarminSnapshot);
  const [garminLoading, setGarminLoading] = useState(false);
  const [garminLoadError, setGarminLoadError] = useState('');
  const [garminDisconnecting, setGarminDisconnecting] = useState(false);
  const disconnectingGarmin = useRef(false);
  const garminFetching = useRef(false);
  const garminRequest = useRef(0);
  const garminSessionScope = useRef(0);
  const deferredGarmin = useRef<GarminSnapshot | null>(null);
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const [foodSearch, setFoodSearch] = useState('');
  const [showAllLibrary, setShowAllLibrary] = useState(false);
  const [trendsNotice, setTrendsNotice] = useState('');
  const [updateWorker, setUpdateWorker] = useState<ServiceWorker | null>(null);
  const queue = useRef<TrackerData | null>(null);
  const saving = useRef(false);
  const blockedSave = useRef(false);
  const refreshing = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mounted = useRef(true);
  const localWork = useRef<Promise<void>>(Promise.resolve());
  const localWrites = useRef(0);
  const changeVersion = useRef(0);
  const journalVersion = useRef<string | undefined>(undefined);
  const deferredJournal = useRef<{ snapshot: JournalSnapshot; version: number } | null>(null);
  const lastLocalError = useRef('');
  const undoing = useRef(false);
  const navigationMode = useRef<'push' | 'replace'>('replace');
  const modalInHistory = useRef(false);
  const closingModalByCode = useRef(false);
  const locationRef = useRef({ view, date, currentDay: todayISO() });
  const lastGarminRefresh = useRef(0);
  // English on the server and first paint; the device's saved choice applies right after mounting.
  const [language, setLanguageState] = useState<Language>('en');

  useEffect(() => {
    let dayTimer: ReturnType<typeof setTimeout>;
    const updateCurrentDay = () => {
      const now = new Date();
      setCurrentDay(todayISO());
      clearTimeout(dayTimer);
      const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
      dayTimer = setTimeout(updateCurrentDay, midnight.getTime() - now.getTime() + 50);
    };
    updateCurrentDay();
    window.addEventListener('focus', updateCurrentDay);
    document.addEventListener('visibilitychange', updateCurrentDay);
    return () => { clearTimeout(dayTimer); window.removeEventListener('focus', updateCurrentDay); document.removeEventListener('visibilitychange', updateCurrentDay); };
  }, []);

  locationRef.current = { view, date, currentDay };

  useEffect(() => { showLanguage(storedLanguage()); }, []);
  function showLanguage(next: Language) {
    setLanguage(next);
    storeLanguage(next);
    setLanguageState(next);
  }
  /** The choice applies at once on this device and syncs with the journal, so other devices follow. */
  async function changeLanguage(next: Language) {
    showLanguage(next);
    if (phaseRef.current !== 'ready' || dataRef.current.preferences?.language === next) return;
    if (!(await updateData(current => ({ ...current, preferences: { ...current.preferences, foodList: foodListPreferences(current), language: next } })))) setSaveError(lastLocalError.current);
  }

  useEffect(() => {
    const onUpdate = (event: Event) => setUpdateWorker((event as CustomEvent<ServiceWorker>).detail);
    window.addEventListener(CALORIES_UPDATE_EVENT, onUpdate);
    // The build may have finished installing before this component mounted.
    navigator.serviceWorker?.getRegistration('/calories/').then(registration => { if (registration?.waiting && navigator.serviceWorker.controller) setUpdateWorker(registration.waiting); }).catch(() => {});
    return () => window.removeEventListener(CALORIES_UPDATE_EVENT, onUpdate);
  }, []);
  async function reloadForUpdate() {
    if (!updateWorker) return;
    // Changes are staged on this device first, so finishing the local write is enough before reloading.
    await localWork.current;
    applyCaloriesUpdate(updateWorker);
  }

  useEffect(() => {
    if (phase !== 'ready') return;
    const url = urlFor(view, date, currentDay);
    const mode = navigationMode.current;
    navigationMode.current = 'replace';
    if (modalInHistory.current || url === `${window.location.pathname}${window.location.search}`) return;
    if (mode === 'push') window.history.pushState(null, '', url);
    else window.history.replaceState(null, '', url);
  }, [view, date, currentDay, phase]);

  // An open dialog owns one history entry, so the phone's Back button closes it instead of leaving the app.
  const modalOpen = Boolean(modal);
  useEffect(() => {
    if (modalOpen && !modalInHistory.current) {
      window.history.pushState({ caloriesDialog: true }, '', window.location.href);
      modalInHistory.current = true;
    } else if (!modalOpen && modalInHistory.current) {
      modalInHistory.current = false;
      closingModalByCode.current = true;
      window.history.back();
    }
  }, [modalOpen]);

  useEffect(() => {
    function onPopState() {
      const current = locationRef.current;
      if (closingModalByCode.current) {
        closingModalByCode.current = false;
        // Keep any view or date the app moved to while the dialog was closing.
        window.history.replaceState(null, '', urlFor(current.view, current.date, current.currentDay));
        return;
      }
      if (modalInHistory.current) { modalInHistory.current = false; setModal(null); return; }
      const next = locationState();
      setView(next.view); setDate(next.date ?? current.currentDay);
    }
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  async function refreshGarmin(force = false) {
    if (phaseRef.current !== 'ready' || garminFetching.current || disconnectingGarmin.current || (modalRef.current && modalRef.current.type !== 'garmin')) return;
    // Imports run hourly; background checks reuse a reading fetched in the last five minutes.
    if (!force && Date.now() - lastGarminRefresh.current < 300_000) return;
    const request = ++garminRequest.current;
    garminFetching.current = true;
    setGarminLoading(true);
    try {
      // Background checks fetch only newly imported days; opening the app or Refresh reloads them all.
      const latest = await client.loadGarmin({ changedOnly: !force });
      if (!mounted.current || request !== garminRequest.current || phaseRef.current !== 'ready') return;
      if (modalRef.current && modalRef.current.type !== 'garmin') deferredGarmin.current = latest;
      else setGarmin(latest);
      lastGarminRefresh.current = Date.now();
      setGarminLoadError('');
    } catch (error) {
      if (mounted.current && request === garminRequest.current && phaseRef.current === 'ready') setGarminLoadError(errorMessage(error));
    } finally {
      if (request === garminRequest.current) { garminFetching.current = false; if (mounted.current) setGarminLoading(false); }
    }
  }

  async function disconnectGarmin() {
    if (!window.confirm(t('Disconnect Garmin? Automatic imports will stop. Previously imported calorie readings will be kept.'))) return;
    const scope = garminSessionScope.current;
    garminRequest.current++; garminFetching.current = false;
    disconnectingGarmin.current = true; setGarminDisconnecting(true); setGarminLoadError('');
    try {
      await client.disconnectGarmin();
      if (scope !== garminSessionScope.current || phaseRef.current !== 'ready') return;
      disconnectingGarmin.current = false;
      setGarmin(current => ({ ...current, status: { ...current.status, state: 'not_connected', last_error_code: null } }));
      if (phaseRef.current === 'ready') await refreshGarmin(true);
    } catch (error) {
      if (scope === garminSessionScope.current && phaseRef.current === 'ready') setGarminLoadError(errorMessage(error));
    } finally { if (scope === garminSessionScope.current) { disconnectingGarmin.current = false; if (mounted.current) setGarminDisconnecting(false); } }
  }

  function acceptJournal(snapshot: JournalSnapshot, expectedChange = changeVersion.current, localStage = false) {
    setOffline(snapshot.offline);
    setJournalScope(client.getJournalScope());
    blockedSave.current = Boolean(snapshot.conflict);
    setSaveError(snapshot.conflict ? translateMessage(snapshot.conflict) : '');
    if (!localStage && modalRef.current) {
      deferredJournal.current = { snapshot, version: expectedChange };
    } else if (changeVersion.current === expectedChange) {
      deferredJournal.current = null;
      journalVersion.current = snapshot.localVersion;
      dataRef.current = snapshot.data;
      setData(snapshot.data);
      queue.current = snapshot.pending ? snapshot.data : null;
      // A language chosen on another device follows the journal here.
      const synced = snapshot.data.preferences?.language;
      if (synced && synced !== getLanguage()) showLanguage(synced);
    }
    setSaveState(snapshot.conflict ? 'error' : snapshot.offline ? 'offline' : queue.current ? 'device' : 'saved');
  }

  function scheduleSync() {
    if (timer.current) clearTimeout(timer.current);
    if (!blockedSave.current && navigator.onLine !== false) timer.current = setTimeout(() => { void flushSave(); }, 500);
  }

  async function loadData() {
    const snapshot = await client.openJournal();
    acceptJournal(snapshot);
    const cachedGarmin = await client.getCachedGarmin();
    if (cachedGarmin) setGarmin(cachedGarmin);
    setPhase('ready');
    if (phaseRef.current === 'ready') void refreshGarmin(true);
    if (snapshot.pending && !snapshot.offline && !snapshot.conflict) scheduleSync();
  }

  async function reloadSavedData() {
    if (saving.current || refreshing.current || localWrites.current) { setSaveError(t('Wait for the current save or refresh to finish before reloading.')); return; }
    if (!window.confirm(t('Reload the saved journal? Unsaved changes on this device will be discarded.'))) return;
    setUndoNotice(null);
    if (timer.current) { clearTimeout(timer.current); timer.current = null; }
    blockedSave.current = true;
    setModal(null);
    setPhase('loading');
    try { acceptJournal(await client.discardJournalChanges()); setPhase('ready'); }
    catch (error) { setPhase('ready'); setSaveState('error'); setSaveError(errorMessage(error)); }
  }

  useEffect(() => {
    mounted.current = true;
    let active = true;
    async function start() {
      if (!client.configured) { setPhase('setup'); return; }
      try {
        const restored = await client.restoreSession();
        if (!active) return;
        if (restored) { setEmail(client.getEmail()); await loadData(); }
        else setPhase('login');
      } catch (error) {
        if (active) { setNotice(errorMessage(error)); setPhase('login'); }
      }
    }
    void start();
    return () => { active = false; mounted.current = false; if (timer.current) clearTimeout(timer.current); };
  }, []);

  useEffect(() => {
    if (phase !== 'ready') return;
    const idle = (window as any).requestIdleCallback as undefined | ((cb: () => void, o?: { timeout: number }) => number);
    const handle = idle ? idle(() => { void loadModals(); }, { timeout: 4000 }) : window.setTimeout(() => { void loadModals(); }, 1500);
    return () => { if (idle) (window as any).cancelIdleCallback?.(handle); else clearTimeout(handle); };
  }, [phase]);

  useEffect(() => {
    if (phase === 'ready') void refreshGarmin(true);
    else { lastGarminRefresh.current = 0; setUndoNotice(null); deferredGarmin.current = null; setGarmin(emptyGarminSnapshot()); setGarminLoading(false); setGarminLoadError(''); disconnectingGarmin.current = false; setGarminDisconnecting(false); }
    return () => { garminRequest.current++; garminSessionScope.current++; garminFetching.current = false; };
  }, [phase]);

  useEffect(() => {
    if (!modal && phase === 'ready' && deferredGarmin.current) { setGarmin(deferredGarmin.current); deferredGarmin.current = null; }
    if (!modal && phase === 'ready' && deferredJournal.current && !localWrites.current && !blockedSave.current) {
      const deferred = deferredJournal.current;
      deferredJournal.current = null;
      if (changeVersion.current === deferred.version) acceptJournal(deferred.snapshot, deferred.version, true);
      else scheduleSync();
    }
  }, [modal, phase]);

  useEffect(() => {
    if (phase !== 'ready') return;
    let active = true;
    let checking = false;
    async function checkSession(refreshData = false) {
      if (!active || checking || document.visibilityState === 'hidden') return;
      checking = true;
      try {
        const valid = await client.restoreSession();
        if (active && valid) void refreshGarmin();
        if (active && !valid) {
          setModal(null);
          setPhase('login');
          setNotice(t('Your session has ended. Sign in again to recover your saved device drafts.'));
        } else if (active && (refreshData || queue.current) && !modalRef.current) {
          await flushSave();
        }
      } catch (error) {
        if (active && !isRecoverableNetworkError(error)) {
          setModal(null); setPhase('login'); setNotice(errorMessage(error));
        }
      }
      finally { checking = false; }
    }
    const sessionTimer = setInterval(() => { if (navigator.onLine !== false) void checkSession(); }, 120_000);
    const onFocus = () => { void checkSession(true); };
    window.addEventListener('focus', onFocus);
    window.addEventListener('online', onFocus);
    const onOffline = () => { setOffline(true); if (!blockedSave.current) setSaveState('offline'); };
    window.addEventListener('offline', onOffline);
    document.addEventListener('visibilitychange', onFocus);
    return () => { active = false; clearInterval(sessionTimer); window.removeEventListener('focus', onFocus); window.removeEventListener('online', onFocus); window.removeEventListener('offline', onOffline); document.removeEventListener('visibilitychange', onFocus); };
  }, [phase]);

  useEffect(() => {
    function preventUnsavedExit(event: BeforeUnloadEvent) {
      if (localWrites.current) { event.preventDefault(); event.returnValue = ''; }
    }
    window.addEventListener('beforeunload', preventUnsavedExit);
    return () => window.removeEventListener('beforeunload', preventUnsavedExit);
  }, []);

  async function flushSave(): Promise<boolean> {
    if (blockedSave.current || refreshing.current) return false;
    if (saving.current) return false;
    if (timer.current) { clearTimeout(timer.current); timer.current = null; }
    saving.current = true;
    await localWork.current;
    const version = changeVersion.current;
    if (blockedSave.current) { saving.current = false; return false; }
    if (navigator.onLine !== false) setSaveState('saving');
    try {
      const snapshot = await client.syncJournal();
      if (mounted.current) acceptJournal(snapshot, version);
      return !snapshot.pending && !snapshot.conflict;
    } catch (error) {
      blockedSave.current = true;
      if (mounted.current) { setSaveState('error'); setSaveError(errorMessage(error)); }
      if (!client.getJournalScope()) { setModal(null); setPhase('login'); setNotice(errorMessage(error)); }
      return false;
    } finally {
      saving.current = false;
      if (changeVersion.current !== version && queue.current && !blockedSave.current) scheduleSync();
    }
  }

  function updateData(transform: (current: TrackerData) => TrackerData): Promise<boolean> {
    localWrites.current++;
    const work = localWork.current.then(async () => {
      let staging = false;
      try {
        const next = transform(dataRef.current);
        const version = ++changeVersion.current;
        queue.current = next; setSaveState('pending');
        staging = true;
        const snapshot = await client.stageJournal(next, journalVersion.current);
        acceptJournal(snapshot, version, true);
        if (!snapshot.conflict) scheduleSync();
        return true;
      } catch (error) {
        lastLocalError.current = errorMessage(error);
        if (staging) { blockedSave.current = true; setSaveState('error'); setSaveError(errorMessage(error)); }
        return false;
      } finally { localWrites.current--; }
    });
    localWork.current = work.then(() => {});
    return work;
  }

  async function updateWithUndo(kind: UndoKind, id: string, transform: (current: TrackerData) => TrackerData, message: (before: TrackerData) => string): Promise<boolean> {
    const scope = client.getJournalScope();
    let action: UndoAction | undefined;
    let text = '';
    const persisted = await updateData(current => {
      if (!scope || client.getJournalScope() !== scope) throw new Error(t('Sign in again before changing your journal.'));
      const next = transform(current);
      action = createUndoAction(current, next, kind, id);
      text = message(current);
      return next;
    });
    if (persisted && action && scope && client.getJournalScope() === scope) setUndoNotice({ action, message: text, scope });
    return persisted;
  }

  async function undoLatest(action: UndoAction, scope: string) {
    if (undoing.current) throw new Error(t('Wait for the current Undo to finish, then try again.'));
    undoing.current = true;
    try {
      if (!(await updateData(current => {
        if (client.getJournalScope() !== scope) throw new Error(t('This Undo belongs to an earlier sign-in.'));
        return undoAction(current, action);
      }))) throw new Error(lastLocalError.current);
      if (action.kind === 'delete-entry') openDay(action.record.date);
      else if (action.kind === 'delete-food') { setView('foods'); setFoodSearch(''); }
      else setView('bank');
    } finally { undoing.current = false; }
  }

  /** Sets the running calorie balance back to 0 from today; allowed once per calendar month. */
  async function resetCarryToday() {
    if (!window.confirm(t('Reset the running calorie balance to 0 from today? You can do this once a month.'))) return;
    if (!(await updateData(current => resetCarry(current, currentDay)))) setSaveError(lastLocalError.current);
  }

  async function removeEntry(id: string) {
    await updateWithUndo('delete-entry', id, current => removeJournalEntry(current, id), before => {
      const entry = before.entries.find(item => item.id === id);
      return entry?.bankPortion ? t('Returned {name} to the food bank.', { name: entry.foodName }) : t('Removed {name}.', { name: entry?.foodName ?? t('entry') });
    });
  }

  function removeFood(id: string): Promise<boolean> {
    return updateWithUndo('delete-food', id, current => ({ ...current, foods: current.foods.filter(food => food.id !== id) }), before => t('Removed {name} from the library.', { name: before.foods.find(food => food.id === id)?.name ?? t('food') }));
  }

  async function removeBankPortion(id: string) {
    await updateWithUndo('delete-bank', id, current => ({ ...current, foodBank: current.foodBank.filter(portion => portion.id !== id) }), before => t('Removed {name}.', { name: before.foodBank.find(portion => portion.id === id)?.name ?? t('prepared portion') }));
  }

  async function signIn(event: FormEvent) {
    event.preventDefault();
    setBusy(true); setNotice('');
    try {
      await client.signIn(email.trim(), password, remember);
      setPassword('');
      await loadData();
    }
    catch (error) { setNotice(errorMessage(error)); }
    finally { setBusy(false); }
  }

  async function signOut() {
    if (saving.current || localWrites.current) { setSaveError(t('Please wait for the current save to finish before signing out.')); return; }
    if (queue.current || saving.current) {
      if (!(await flushSave())) {
        if (!window.confirm(t('Sign out and discard unsaved changes on this device? Cancel and export a backup first if you want to keep them.'))) return;
        queue.current = null;
        if (timer.current) { clearTimeout(timer.current); timer.current = null; }
      }
    }
    setBusy(true);
    setUndoNotice(null);
    if (journalScope) clearFormDrafts(journalScope);
    deferredJournal.current = null;
    const signOutRequest = client.signOut();
    garminRequest.current++; deferredGarmin.current = null; setGarmin(emptyGarminSnapshot()); setGarminLoadError(''); setGarminLoading(false);
    setPhase('login'); setModal(null); setData(emptyData()); dataRef.current = emptyData(); setJournalScope(null); journalVersion.current = undefined; setOffline(false); setRecoveryNotice(''); setNotice(''); setSaveError(''); setSaveState('saved'); blockedSave.current = false;
    try { const signOutNotice = await signOutRequest; setNotice(signOutNotice ? translateMessage(signOutNotice) : ''); }
    catch (error) { setNotice(errorMessage(error)); }
    finally { setBusy(false); }
  }

  async function saveFood(food: Food, originalRecordJson: string) {
    const returnToLog = modal?.type === 'food' && modal.returnToLog;
    if (!(await updateData(current => {
      assertCurrentRecord(current.foods.find(item => item.id === food.id) ?? null, originalRecordJson, food, 'this library food');
      return { ...current, foods: current.foods.some(item => item.id === food.id) ? current.foods.map(item => item.id === food.id ? food : item) : [...current.foods, food] };
    }))) throw new Error(lastLocalError.current);
    setModal(returnToLog ? { type: 'entry', foodId: food.id } : null);
  }

  async function saveEntry(entry: Entry, originalRecordJson: string) {
    if (!(await updateData(current => {
      const saved = current.entries.find(item => item.id === entry.id) ?? null;
      assertCurrentRecord(saved, originalRecordJson, entry, 'this journal entry');
      // An entry eaten from the food bank still goes back there when removed, unless it was changed to another food.
      const next = saved?.bankPortion && saved.foodId === entry.foodId ? { ...entry, bankPortion: saved.bankPortion } : entry;
      return { ...current, days: { ...current.days, [entry.date]: settingsForDay(current, entry.date) }, entries: saved ? current.entries.map(item => item.id === entry.id ? next : item) : [...current.entries, entry] };
    }))) throw new Error(lastLocalError.current);
    setModal(null);
  }

  async function saveBankPortions(portions: BankPortion[]) {
    const persisted = await updateData(current => addPreparedPortions(current, portions));
    if (!persisted) throw new Error(lastLocalError.current);
    setModal(null); setView('bank');
  }

  async function eatBankPortion(portionId: string, entryDate: string, meal: string, grams?: number) {
    // Grams eaten from a batch kept by weight become one new entry; its ID is fixed before the save so a retry logs it once.
    const amount = grams === undefined ? undefined : { grams, entryId: newId() };
    if (!(await updateWithUndo('consume-bank', portionId, current => consumeFoodBankPortion(current, portionId, entryDate, meal, amount), before => t('Logged {name}.', { name: before.foodBank.find(portion => portion.id === portionId)?.name ?? t('prepared portion') })))) throw new Error(lastLocalError.current);
    setModal(null); openDay(entryDate);
  }

  async function applyPlanDeficit(deficit: number) {
    const rounded = Math.round(deficit);
    if (!(await updateData(current => ({
      ...current,
      defaults: { ...current.defaults, deficit: rounded },
      days: current.days[currentDay] ? { ...current.days, [currentDay]: { ...current.days[currentDay], deficit: rounded } } : current.days,
    })))) throw new Error(lastLocalError.current);
    setTrendsNotice(t('Your default deficit is now {kcal} kcal, starting today.', { kcal: number(rounded) }));
  }

  async function saveFoodList(change: Partial<FoodListPreferences>) {
    setShowAllLibrary(false);
    if (!(await updateData(current => ({ ...current, preferences: { ...current.preferences, foodList: { ...foodListPreferences(current), ...change } } })))) setSaveError(lastLocalError.current);
  }

  function openFoodBank() { setModal(null); setView('bank'); }

  function openDay(nextDate: string) { setDate(nextDate); if (view !== 'journal') navigationMode.current = 'push'; setView('journal'); }
  function changeView(next: View) { if (next !== view) navigationMode.current = 'push'; setView(next); setTrendsNotice(''); }

  function resumeFormDraft(draft: FormDraftSummary) {
    setRecoveryNotice('');
    if (draft.date) setDate(draft.date);
    if (draft.kind === 'entry') {
      const entry = draft.entryId ? dataRef.current.entries.find(item => item.id === draft.entryId) : undefined;
      if (draft.entryId && !entry) { setRecoveryNotice(t('The entry for this draft was removed. You can discard the draft below.')); return; }
      setView('journal'); setModal({ type: 'entry', entry, foodId: draft.foodId });
    } else if (draft.kind === 'food') {
      const food = draft.foodId ? dataRef.current.foods.find(item => item.id === draft.foodId) : undefined;
      if (draft.foodId && !food) { setRecoveryNotice(t('The food for this draft was removed. You can discard the draft below.')); return; }
      setView('foods'); setModal({ type: 'food', food });
    } else if (draft.kind === 'targets') { setView('journal'); setModal({ type: 'targets' }); }
    else { setView('bank'); setModal({ type: 'bank-prepare' }); }
  }

  const entriesByDate = useMemo(() => {
    const map = new Map<string, Entry[]>();
    for (const entry of data.entries) { const list = map.get(entry.date); if (list) list.push(entry); else map.set(entry.date, [entry]); }
    return map;
  }, [data.entries]);
  const dayEntries = entriesByDate.get(date) ?? NO_ENTRIES;
  const targets = settingsForDay(data, date, entriesByDate.has(date));
  const burned = effectiveBurned(date, targets, garmin.days, currentDay);
  const ledger = useMemo(() => calorieLedger(data, garmin.days, currentDay), [data, garmin.days, currentDay]);
  const carryIn = carryBefore(date, ledger);
  const carryIsProvisional = Boolean(ledger.provisional && date > ledger.provisional.date);
  const carryReset = { available: canResetCarry(data, currentDay), usedOn: carryResetUsed(data, currentDay), next: nextCarryReset(currentDay) };
  const foodList = foodListPreferences(data);
  const ranked = useMemo(() => rankFoods(data.foods, data.entries, currentDay, foodList), [data.foods, data.entries, currentDay, foodList.window, foodList.sort]);
  const sortedFoods = ranked.foods;
  const recentIds = ranked.usedIds;
  const lastQuantities = useMemo(() => {
    const latest = new Map<string, Entry>();
    for (const entry of data.entries) if (entry.source !== 'manual') { const seen = latest.get(entry.foodId); if (!seen || entry.date >= seen.date) latest.set(entry.foodId, entry); }
    return Object.fromEntries([...latest].map(([foodId, entry]) => [foodId, { quantity: entry.quantity, ...(entry.pieces !== undefined ? { pieces: entry.pieces } : {}), state: entry.state }]));
  }, [data.entries]);
  const libraryIds = useMemo(() => new Set(data.foods.map(food => food.id)), [data.foods]);

  return <div className="calorie-app">
    {updateWorker && <div className="cal-update-banner" role="status"><span>{t('A new version of Calories is ready.')}</span><button className="cal-button cal-button-small cal-button-primary" onClick={() => void reloadForUpdate()}><Icon name="refresh" size={16}/>{t('Reload')}</button></div>}
    {phase !== 'ready' ? <main className="cal-auth-shell">
      <a className="cal-home-link" href="/">{t('← Back to my website')}</a>
      <div className="cal-auth-brand"><span className="cal-brand-mark"><Icon name="leaf" size={24}/></span><span>calories<span className="cal-brand-dot">.</span></span></div>
      {phase === 'loading' ? <div className="cal-auth-card cal-loading" role="status"><span className="cal-spinner"/><h1>{t('Opening your journal')}</h1><p>{t('Checking your saved session.')}</p></div>
        : phase === 'setup' ? <Setup onConfigure={(config) => { client.configure(config); setPhase('login'); setNotice(''); }} />
        : <div className="cal-auth-card">
          <h1>{t('Sign in')}</h1>
          <form onSubmit={signIn} className="cal-form">
            <label>{t('Email')}<input type="email" value={email} onChange={event => setEmail(event.target.value)} autoComplete="username" required autoCapitalize="none" spellCheck={false} placeholder={t('Your account email')} /></label>
            <label>{t('Password')}<input type="password" value={password} onChange={event => setPassword(event.target.value)} autoComplete="current-password" required placeholder={t('Your password')} /></label>
            <label className="cal-checkbox"><input type="checkbox" checked={remember} onChange={event => setRemember(event.target.checked)}/><span>{t('Remember this device for 30 days')}<small>{t('Leave unchecked on a shared device.')}</small></span></label>
            {notice && <p className="cal-form-error" role="alert">{notice}</p>}
            <button className="cal-button cal-button-primary cal-button-full" disabled={busy}>{t(busy ? 'Signing in…' : 'Open my journal')}<Icon name="arrow" size={18}/></button>
          </form>
          {queue.current && <button className="cal-text-button cal-auth-config" onClick={() => downloadFile(JSON.stringify(queue.current, null, 2), `calories-unsaved-${todayISO()}.json`, 'application/json')}>{t('Export unsaved changes')}</button>}
          <button className="cal-text-button cal-auth-config" onClick={() => { setPhase('setup'); setNotice(''); }}>{t('Connection settings')}</button>
        </div>}
      <LanguagePicker language={language} onChange={next => void changeLanguage(next)} compact/>
    </main> : <FormDraftProvider key={journalScope} scope={journalScope}>
      <header className="cal-header">
        <a href="/calories/" className="cal-brand" aria-label={t('Calories home')}><span className="cal-brand-mark"><Icon name="leaf" size={22}/></span><span>calories<span className="cal-brand-dot">.</span></span></a>
        <nav className="cal-nav" aria-label={t('Journal navigation')}>
          {([['journal', 'Journal'], ['foods', 'Foods'], ['bank', 'Food bank'], ['summary', 'Summary']] as [View, string][]).map(([key, label]) => <button key={key} className={view === key ? 'is-active' : ''} aria-current={view === key ? 'page' : undefined} onClick={() => changeView(key)}>{t(label)}</button>)}
        </nav>
        <div className="cal-header-tools">
          <span className={`cal-sync cal-sync-${saveState}`} role="status" aria-live="polite">{['saved', 'device', 'offline'].includes(saveState) ? <Icon name="check" size={13}/> : <span className="cal-status-dot"/>}<span>{t(saveState === 'saved' ? 'All saved' : saveState === 'error' ? 'Needs attention' : saveState === 'device' ? 'Saved on device' : saveState === 'offline' ? 'Offline · on device' : 'Saving…')}</span></span>
          <button className="cal-icon-button" onClick={() => setModal({ type: 'settings' })} title={t('Settings')} aria-label={t('Settings')}><Icon name="gear"/></button>
          <button className="cal-icon-button" onClick={() => setModal({ type: 'transfer' })} title={t('Backup & import')} aria-label={t('Backup and import')}><Icon name="download"/></button>
          <button className="cal-icon-button" onClick={() => void signOut()} title={t('Sign out')} aria-label={t('Sign out')} disabled={busy}><Icon name="logout"/></button>
        </div>
      </header>

      {saveError && <div className="cal-save-alert" role="alert"><div><strong>{t('Your latest changes haven’t synced.')}</strong><p>{saveError}</p></div><button className="cal-button cal-button-small" onClick={() => setModal({ type: 'transfer' })}>{t('Export unsaved')}</button><button className="cal-text-button" onClick={() => void reloadSavedData()} disabled={busy || saving.current || refreshing.current}>{t('Reload saved data')}</button></div>}

      {(offline || saveState === 'device') && !saveError && <div className="cal-offline-notice" role="status"><div><strong>{t(offline ? 'Your journal is available offline.' : 'Saved on this device.')}</strong><p>{t(queue.current ? 'Your changes are kept here and will sync when a connection is available.' : 'Showing the journal and Garmin readings saved on this device.')} {t('Photo reading needs a connection.')}</p></div><button className="cal-button cal-button-small" disabled={saveState === 'saving'} onClick={() => void flushSave()}><Icon name="refresh" size={16}/>{t('Sync now')}</button></div>}

      <main className="cal-main">
        <DraftRecovery onResume={resumeFormDraft} notice={recoveryNotice}/>
        {view === 'journal' && <JournalView date={date} currentDay={currentDay} dayEntries={dayEntries} targets={targets} burned={burned} ledger={ledger} carryIn={carryIn} carryIsProvisional={carryIsProvisional} carryReset={carryReset} onResetCarry={resetCarryToday} garmin={garmin} garminLoading={garminLoading} garminLoadError={garminLoadError} libraryIds={libraryIds} onOpenDay={openDay} onModal={setModal} onRemoveEntry={removeEntry}/>}

        {view === 'bank' && <>
          <h1 className="cal-sr-only">{t('Food bank')}</h1>
          <FoodBankView portions={data.foodBank} onPrepare={() => setModal({ type: 'bank-prepare' })} onEat={portion => setModal({ type: 'bank-consume', portion })} onRemove={id => void removeBankPortion(id)}/>
        </>}

        {view === 'foods' && <FoodsView foods={data.foods} sortedFoods={sortedFoods} recentIds={recentIds} foodList={foodList} search={foodSearch} onSearch={setFoodSearch} showAll={showAllLibrary} onShowAll={setShowAllLibrary} onSaveFoodList={saveFoodList} onModal={setModal} onRemoveFood={removeFood}/>}

        {view === 'summary' && <SummaryView data={data} garminDays={garmin.days} currentDay={currentDay} ledger={ledger} entriesByDate={entriesByDate} trendsNotice={trendsNotice} onApplyDeficit={applyPlanDeficit} onOpenDay={openDay} onExport={() => setModal({ type: 'transfer' })}/>}
      </main>

      {view === 'journal' && !modal && <button className={`cal-fab${undoNotice ? ' cal-fab-raised' : ''}`} onClick={() => setModal({ type: 'entry' })}><Icon name="plus" size={20}/>{t('Log food')}</button>}

      {undoNotice && <UndoNotice id={undoNotice.action.id} message={undoNotice.message} active={!modal} onUndo={() => undoLatest(undoNotice.action, undoNotice.scope)} onDismiss={() => setUndoNotice(current => current?.action.id === undoNotice.action.id ? null : current)}/>}

      {modal && <Modal onClose={() => setModal(null)} dismissOnBackdrop={modal.type === 'food-details' || modal.type === 'protein-cost' || modal.type === 'garmin' || modal.type === 'settings'}><Suspense fallback={<div className="cal-loading" role="status"><span className="cal-spinner"/><p>{t('Opening…')}</p></div>}>{modal.type === 'settings' ? <SettingsDialog language={language} onLanguage={next => void changeLanguage(next)} onClose={() => setModal(null)}/>
        : modal.type === 'entry' ? <EntryEditor key={modal.entry?.id ?? modal.foodId ?? 'new-entry'} entry={modal.entry} initialFoodId={modal.foodId} initialMeal={modal.meal} lastQuantities={lastQuantities} recentFoodIds={recentIds ?? undefined} recentWindow={foodList.window} foods={sortedFoods} date={date} onSave={saveEntry} readMealPhoto={(input, signal) => client.estimateMealPhoto(input, signal)} onAddFood={() => setModal({ type: 'food', returnToLog: true })} onFoodBank={openFoodBank} bankCount={data.foodBank.length} onClose={() => setModal(null)}/>
        : modal.type === 'food-details' ? <FoodDetails food={data.foods.find(food => food.id === modal.food.id) ?? modal.food} entries={data.entries} currentDay={currentDay} onOpenDay={day => { setModal(null); openDay(day); }} onLog={() => setModal({ type: 'entry', foodId: modal.food.id })} onClose={() => setModal(null)}/>
        : modal.type === 'protein-cost' ? <ProteinCost foods={data.foods} onOpenFood={food => setModal({ type: 'food-details', food })} onClose={() => setModal(null)}/>
        : modal.type === 'food' ? <FoodEditor key={modal.food?.id ?? 'new-food'} food={modal.food} readPhotos={(input, signal) => client.readFoodPhotos(input, signal)} onSave={saveFood} onClose={() => setModal(null)}/>
        : modal.type === 'bank-prepare' ? <FoodBankEditor foods={sortedFoods} onSave={saveBankPortions} onClose={() => setModal(null)}/>
        : modal.type === 'bank-consume' ? <FoodBankConsume portion={modal.portion} date={date} onSave={(entryDate, meal, grams) => eatBankPortion(modal.portion.id, entryDate, meal, grams)} onClose={() => setModal(null)}/>
        : modal.type === 'targets' ? <TargetsEditor date={date} currentDay={currentDay} settings={targets} defaultSettings={data.defaults} garminDays={garmin.days} carryIn={carryIn} carryIsProvisional={carryIsProvisional} onSave={async (settings, makeDefault, originalRecordJson, originalDefaultsJson) => {
          if (!(await updateData(current => {
            assertCurrentRecord(settingsForDay(current, date), originalRecordJson, settings, 'these daily targets');
            const defaults = makeDefault ? { ...current.defaults, deficit: settings.deficit, protein: DAILY_PROTEIN_GRAMS } : current.defaults;
            if (makeDefault) assertCurrentRecord(current.defaults, originalDefaultsJson, defaults, 'the default targets');
            return { ...current, days: { ...current.days, [date]: settings }, defaults };
          }))) throw new Error(lastLocalError.current);
          setModal(null);
        }} onClose={() => setModal(null)}/>
        : modal.type === 'garmin' ? <GarminConnection date={date} currentDay={currentDay} snapshot={garmin} loading={garminLoading || garminDisconnecting} disconnecting={garminDisconnecting} error={garminLoadError} onRefresh={() => void refreshGarmin(true)} onDisconnect={() => void disconnectGarmin()} onClose={() => setModal(null)}/>
        : <TransferDialog data={queue.current ?? data} onImport={async (next) => { if (!(await updateData(() => next))) throw new Error(t('The backup could not be saved on this device.')); setUndoNotice(null); setModal(null); }} onClose={() => setModal(null)}/>}</Suspense></Modal>}
    </FormDraftProvider>}
  </div>;
}

function DraftRecovery({ onResume, notice }: { onResume: (draft: FormDraftSummary) => void; notice: string }) {
  const { drafts, discard } = useFormDrafts();
  if (!drafts.length) return null;
  return <section className="cal-draft-recovery" aria-label={t('Unfinished drafts')}><div><strong>{t('Unfinished forms')}</strong><p>{t('Saved on this device.')}</p></div>{notice && <p role="status">{notice}</p>}<ul>{drafts.map(draft => <li key={draft.key}><span>{draft.label}</span><div><button className="cal-text-button" onClick={() => onResume(draft)}>{t('Resume')}<span className="cal-sr-only"> {draft.label}</span></button><button className="cal-icon-button" onClick={() => discard(draft.key)} aria-label={t('Discard {name} draft', { name: draft.label })}><Icon name="close" size={16}/></button></div></li>)}</ul></section>;
}

function Setup({ onConfigure }: { onConfigure: (config: { url: string; key: string; email?: string }) => void }) {
  const [url, setUrl] = useState('');
  const [key, setKey] = useState('');
  const [error, setError] = useState('');
  function submit(event: FormEvent) {
    event.preventDefault(); setError('');
    try { onConfigure({ url: url.trim(), key: key.trim() }); }
    catch (error) { setError(errorMessage(error)); }
  }
  return <div className="cal-auth-card cal-setup-card"><h1>{t('Connect storage')}</h1><p className="cal-auth-intro">{t('Your journal uses your Supabase project to keep your iPhone and Mac in sync.')}</p><div className="cal-setup-guide"><Icon name="book" size={19}/><div><strong>{t('Set up your project first')}</strong><p>{t('Follow the short guide to create your database and personal account.')}</p><a href="/calories/setup/" target="_blank" rel="noreferrer">{t('Open setup guide ↗')}</a></div></div><form className="cal-form" onSubmit={submit}><label>{t('Supabase project URL')}<input type="url" value={url} onChange={event => setUrl(event.target.value)} placeholder="https://your-project.supabase.co" autoComplete="off" autoCapitalize="none" spellCheck={false} required/></label><label>{t('Publishable / anon key')}<textarea value={key} onChange={event => setKey(event.target.value)} placeholder={t('Paste your public project key')} spellCheck={false} required rows={3}/><small className="cal-field-hint">{t('Use only the public publishable or anon key. Never use a service-role or secret key.')}</small></label>{error && <p className="cal-form-error" role="alert">{error}</p>}<button className="cal-button cal-button-primary cal-button-full">{t('Connect journal')}<Icon name="arrow" size={18}/></button></form><p className="cal-setup-note">{t('Connection details are saved on this device. Your account password protects access to your data.')}</p></div>;
}

/** A tap outside closes only read-only dialogs; forms close with Cancel, Escape or Back, so a stray tap never discards one. */
function Modal({ children, onClose, dismissOnBackdrop = false }: { children: ReactNode; onClose: () => void; dismissOnBackdrop?: boolean }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = previousOverflow; element?.close(); };
  }, []);
  return <dialog className="cal-dialog" aria-labelledby="cal-dialog-title" ref={dialog} onCancel={(event) => { event.preventDefault(); onClose(); }} onClick={event => { if (dismissOnBackdrop && event.target === dialog.current) { const rect = dialog.current.getBoundingClientRect(); if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) onClose(); } }}><div className="cal-modal-content">{children}</div></dialog>;
}


function LanguagePicker({ language, onChange, compact = false }: { language: Language; onChange: (language: Language) => void; compact?: boolean }) {
  return <div className={`cal-entry-mode-switch cal-language-switch${compact ? ' cal-language-compact' : ''}`} role="group" aria-label={t('Language')}>{LANGUAGES.map(option => <button key={option} type="button" lang={option} className={language === option ? 'is-active' : ''} aria-pressed={language === option} onClick={() => onChange(option)}>{LANGUAGE_NAMES[option]}</button>)}</div>;
}

function SettingsDialog({ language, onLanguage, onClose }: { language: Language; onLanguage: (language: Language) => void; onClose: () => void }) {
  return <>
    <ModalHeader title={t('Settings')} eyebrow={t('SETTINGS')} onClose={onClose}/>
    <div className="cal-form">
      <div className="cal-settings-row"><strong>{t('Language')}</strong><p className="cal-field-hint">{t('Saved with your journal, so your other devices switch too.')}</p><LanguagePicker language={language} onChange={onLanguage}/></div>
    </div>
    <div className="cal-modal-actions"><button className="cal-button cal-button-primary" type="button" onClick={onClose}>{t('Done')}</button></div>
  </>;
}
