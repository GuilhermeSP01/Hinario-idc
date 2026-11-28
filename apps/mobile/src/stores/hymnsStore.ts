import { defineStore } from 'pinia';
import { log, reportError, operationId, normalizeError } from '@hinario/observability';
import { computed, ref } from 'vue';
import { compareHymns, HymnSearchEngine, type Hymn, type HymnSearchResult } from '@hinario/core';
import {
  fetchHymnsDelta,
  fetchRemoteMetadata,
  getOrInitFirestore,
  isFirebaseConfigured,
  INITIAL_HINARIO_VERSION,
  INITIAL_HYMNS_SEED,
} from '@hinario/firebase';
import { localDb } from '@/db/localDatabase';
import {
  getStoredLastHymnId,
  getStoredLocalVersion,
  setStoredLastHymnId,
  setStoredLocalVersion,
} from '@/services/preferences';
import { useWorshipStore } from '@/stores/worshipStore';

export type HymnNavigationContext = 'all' | 'worship';

const SEARCH_CACHE_ID = 'main';

export const useHymnsStore = defineStore('hymns', () => {
  const hymns = ref<Hymn[]>([]);
  const currentHymnId = ref<string | null>(null);
  const navigationContext = ref<HymnNavigationContext>('all');
  const searchQuery = ref<string>('');
  const localVersion = ref<number>(0);
  const isReady = ref<boolean>(false);
  let pendingSync: Promise<void> | undefined;

  const searchEngine = new HymnSearchEngine();
  const worshipStore = useWorshipStore();

  const hymnsById = computed(() => {
    const map = new Map<string, Hymn>();
    for (const h of hymns.value) {
      if (!h.deleted) {
        map.set(h.id, h);
      }
    }
    return map;
  });

  const sortedHymns = computed(() =>
    [...hymns.value]
      .filter((h) => !h.deleted)
      .sort(compareHymns)
  );

  const worshipHymns = computed<Hymn[]>(() => {
    const list: Hymn[] = [];
    for (const id of worshipStore.worshipIds) {
      const found = hymnsById.value.get(id);
      if (found) {
        list.push(found);
      }
    }
    return list;
  });

  const activeNavigationList = computed<Hymn[]>(() => {
    if (
      navigationContext.value === 'worship' &&
      currentHymn.value &&
      worshipStore.hasHymn(currentHymn.value.id)
    ) {
      return worshipHymns.value;
    }
    return sortedHymns.value;
  });

  const currentHymn = computed<Hymn | null>(() => {
    if (currentHymnId.value && hymnsById.value.has(currentHymnId.value)) {
      return hymnsById.value.get(currentHymnId.value) ?? null;
    }
    return sortedHymns.value[0] ?? null;
  });

  const currentHymnIndex = computed(() => {
    if (!currentHymn.value) return -1;
    return activeNavigationList.value.findIndex((h) => h.id === currentHymn.value?.id);
  });

  const previousHymn = computed<Hymn | null>(() => {
    const idx = currentHymnIndex.value;
    return idx > 0 ? (activeNavigationList.value[idx - 1] ?? null) : null;
  });

  const nextHymn = computed<Hymn | null>(() => {
    const idx = currentHymnIndex.value;
    return idx >= 0 && idx < activeNavigationList.value.length - 1
      ? (activeNavigationList.value[idx + 1] ?? null)
      : null;
  });

  const searchResults = computed<HymnSearchResult[]>(() => {
    return searchEngine.search(searchQuery.value, hymnsById.value);
  });

  function searchCustom(query: string): HymnSearchResult[] {
    return searchEngine.search(query, hymnsById.value);
  }

  /**
   * Carrega ou reconstrói o índice de busca, utilizando o cache no IndexedDB
   * caso a versão e quantidade de hinos não tenham mudado.
   */
  async function loadOrBuildSearchIndex(activeHymns: Hymn[], version: number): Promise<void> {
    const start = performance.now();
    const cached = await localDb.searchCache.get(SEARCH_CACHE_ID);
    if (
      cached &&
      cached.version === version &&
      cached.hymnCount === activeHymns.length &&
      searchEngine.loadSerializedIndex(cached.serializedIndex)
    ) {
      log('hymns.index.loaded', { hymnCount: activeHymns.length, localVersion: version, durationMs: performance.now() - start });
      return;
    }

    searchEngine.buildIndex(activeHymns);
    await localDb.searchCache.put({
      id: SEARCH_CACHE_ID,
      version,
      hymnCount: activeHymns.length,
      serializedIndex: searchEngine.serializeIndex(),
      updatedAt: new Date().toISOString(),
    });
    log('hymns.index.rebuilt', { hymnCount: activeHymns.length, localVersion: version, durationMs: performance.now() - start });
  }

  /**
   * Inicializa a camada local (IndexedDB + Seed inicial) e dispara a sincronização
   * silenciosa em background com o Firestore quando conectado à internet.
   */
  async function initHymns(): Promise<void> {
    let version = await getStoredLocalVersion();
    let storedHymns = await localDb.hymns.toArray();

    // Primeiro uso ou atualização do seed embutido no app: popula/atualiza o IndexedDB
    // Clientes anteriores podiam marcar a versão como sincronizada após ignorar hinos sem número.
    const storedUnnumberedIds = new Set(storedHymns.filter((h) => !h.deleted && h.number === null).map((h) => h.id));
    const seedNeedsRepair = version === INITIAL_HINARIO_VERSION &&
      INITIAL_HYMNS_SEED.some((h) => h.number === null && !storedUnnumberedIds.has(h.id));
    if (storedHymns.length === 0 || version < INITIAL_HINARIO_VERSION || seedNeedsRepair) {
      await localDb.transaction('rw', localDb.hymns, localDb.searchCache, async () => {
        await localDb.hymns.clear();
        await localDb.hymns.bulkPut(INITIAL_HYMNS_SEED);
        await localDb.searchCache.delete(SEARCH_CACHE_ID);
      });
      storedHymns = [...INITIAL_HYMNS_SEED];
      version = INITIAL_HINARIO_VERSION;
      log('hymns.seed.loaded', { hymnCount: storedHymns.length, localVersion: version });
      await setStoredLocalVersion(version);
    }

    const activeHymns = storedHymns.filter((h) => !h.deleted);
    hymns.value = activeHymns;
    localVersion.value = version;

    await loadOrBuildSearchIndex(activeHymns, version);

    // Restaura o último hino aberto ou seleciona o primeiro hino
    const lastId = await getStoredLastHymnId();
    if (lastId && activeHymns.some((h) => h.id === lastId)) {
      currentHymnId.value = lastId;
    } else if (activeHymns.length > 0) {
      const first = sortedHymns.value[0];
      if (first) {
        currentHymnId.value = first.id;
      }
    }

    isReady.value = true;

    // Dispara a verificação silenciosa em background (sem bloquear a UI)
    void syncWithFirestore();

    if (typeof window !== 'undefined') {
      window.addEventListener('online', () => {
        void syncWithFirestore();
      });
    }
  }

  function syncWithFirestore(): Promise<void> {
    pendingSync ??= syncWithFirestoreInBackground().finally(() => {
      pendingSync = undefined;
    });
    return pendingSync;
  }

  /**
   * Verifica silenciosamente a versão atual no Firestore e baixa apenas o delta de hinos.
   */
  async function syncWithFirestoreInBackground(): Promise<void> {
    const start = performance.now();
    const context = { operationId: operationId(), localVersion: localVersion.value };
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      log('hymns.sync.skipped', { ...context, reason: 'offline' });
      return;
    }

    const config = {
      apiKey: import.meta.env.VITE_FIREBASE_API_KEY,
      authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN,
      projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID,
      storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET,
      messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID,
      appId: import.meta.env.VITE_FIREBASE_APP_ID,
    };
    const db = getOrInitFirestore(config);

    if (!db) {
      log('hymns.sync.skipped', { ...context, reason: isFirebaseConfigured(config) ? 'unavailable' : 'unconfigured' });
      return;
    }
    let stage: 'remote' | 'storage' = 'remote';
    log('hymns.sync.started', context);

    try {
      const remoteMeta = await fetchRemoteMetadata(db);
      if (!remoteMeta || remoteMeta.currentVersion <= localVersion.value) {
        log('hymns.sync.skipped', { ...context, reason: remoteMeta ? 'up_to_date' : 'no_metadata', remoteVersion: remoteMeta?.currentVersion });
        return;
      }

      const deltaHymns = await fetchHymnsDelta(db, localVersion.value);
      stage = 'storage';
      if (deltaHymns.length > 0) {
        const toDeleteIds = deltaHymns.filter((h) => h.deleted).map((h) => h.id);
        const toUpsert = deltaHymns.filter((h) => !h.deleted);

        await localDb.transaction('rw', localDb.hymns, async () => {
          if (toDeleteIds.length > 0) {
            await localDb.hymns.bulkDelete(toDeleteIds);
          }
          if (toUpsert.length > 0) {
            await localDb.hymns.bulkPut(toUpsert);
          }
        });
      }

      const updatedHymns = (await localDb.hymns.toArray()).filter((h) => !h.deleted);
      hymns.value = updatedHymns;
      localVersion.value = remoteMeta.currentVersion;
      await setStoredLocalVersion(remoteMeta.currentVersion);

      // Atualiza o índice em memória e persiste o novo cache no IndexedDB
      searchEngine.buildIndex(updatedHymns);
      await localDb.searchCache.put({
        id: SEARCH_CACHE_ID,
        version: remoteMeta.currentVersion,
        hymnCount: updatedHymns.length,
        serializedIndex: searchEngine.serializeIndex(),
        updatedAt: new Date().toISOString(),
      });
      log('hymns.sync.succeeded', { ...context, remoteVersion: remoteMeta.currentVersion, receivedCount: deltaHymns.length,
        removedCount: deltaHymns.filter(hymn => hymn.deleted).length, durationMs: performance.now() - start });
    } catch (error) {
      if (stage === 'remote' && normalizeError(error).errorCode === 'unavailable') {
        log('hymns.sync.skipped', { ...context, reason: 'unavailable', durationMs: performance.now() - start });
      } else {
        reportError(stage === 'remote' ? 'hymns.sync.remote_failed' : 'hymns.sync.storage_failed', error,
          { ...context, durationMs: performance.now() - start });
      }
      // Preserve offline behavior; reporting does not interrupt use of local hymns.
    }
  }

  async function selectHymn(hymnId: string, context?: HymnNavigationContext): Promise<void> {
    if (!hymnsById.value.has(hymnId)) return;
    if (context) {
      navigationContext.value = context;
    }
    currentHymnId.value = hymnId;
    await setStoredLastHymnId(hymnId);
  }

  return {
    hymns,
    sortedHymns,
    worshipHymns,
    hymnsById,
    currentHymnId,
    currentHymn,
    currentHymnIndex,
    navigationContext,
    previousHymn,
    nextHymn,
    searchQuery,
    searchResults,
    localVersion,
    isReady,
    syncWithFirestore,
    initHymns,
    selectHymn,
    searchCustom,
  };
});
