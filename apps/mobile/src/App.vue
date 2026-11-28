<script setup lang="ts">
import { log, reportError, operationId, normalizeError } from '@hinario/observability';
import { onMounted, ref } from 'vue';
import { RouterView, useRouter } from 'vue-router';
import { App as CapApp } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';
import BottomNav from '@/components/BottomNav.vue';
import { useSettingsStore } from '@/stores/settingsStore';
import { useFavoritesStore } from '@/stores/favoritesStore';
import { useWorshipStore } from '@/stores/worshipStore';
import { useHymnsStore } from '@/stores/hymnsStore';
import { decodeWorshipSeed, extractWorshipSeedFromUrl } from '@/services/worshipShare';

const router = useRouter();
const settingsStore = useSettingsStore();
const favoritesStore = useFavoritesStore();
const worshipStore = useWorshipStore();
const hymnsStore = useHymnsStore();
const missingSharedHymns = ref(0);

async function processSharedUrlIfPresent(rawUrlOrSearch: string): Promise<void> {
  const seed = extractWorshipSeedFromUrl(rawUrlOrSearch);
  if (!seed) return;

  const decoded = decodeWorshipSeed(seed);
  if (!decoded) return;

  if (decoded.ids.some((id) => !hymnsStore.hymnsById.has(id))) {
    await hymnsStore.syncWithFirestore();
  }
  const resolvedIds = decoded.ids.filter((id) => hymnsStore.hymnsById.has(id));
  missingSharedHymns.value = decoded.missingLegacyNumbers + decoded.ids.length - resolvedIds.length;

  if (resolvedIds.length > 0) await worshipStore.handleIncomingSharedWorship(resolvedIds);
  await router.replace({ path: '/', query: {} });
}

onMounted(async () => {
  const start = performance.now();
  const context = { operationId: operationId() };
  log('app.init.started', context);
  try {
    await Promise.all([
      settingsStore.initSettings(),
      favoritesStore.initFavorites(),
      worshipStore.initWorship(),
      hymnsStore.initHymns(),
    ]);

    if (typeof window !== 'undefined' && window.location.search) {
      await processSharedUrlIfPresent(window.location.search);
    }

    if (Capacitor.isNativePlatform()) {
      try {
        const launchUrl = await CapApp.getLaunchUrl();
        if (launchUrl?.url) {
          await processSharedUrlIfPresent(launchUrl.url);
        }
        await CapApp.addListener('appUrlOpen', (event) => {
          if (event.url) {
            void processSharedUrlIfPresent(event.url);
          }
        });
      } catch (error) {
        if (['UNIMPLEMENTED', 'UNAVAILABLE'].includes(normalizeError(error).errorCode)) {
          log('native.plugin.unavailable', { plugin: 'deep_link' });
        } else {
          reportError('native.plugin.failed', error, { plugin: 'deep_link' });
        }
        // Preserve fallback when a native feature cannot be initialized.
      }
    }
    log('app.init.succeeded', { ...context, durationMs: performance.now() - start });
  } catch (error) {
    reportError('app.init.failed', error, { ...context, durationMs: performance.now() - start });
    throw error;
  }
});
</script>

<template>
  <div class="min-h-dvh safe-top">
    <main v-if="hymnsStore.isReady">
      <div v-if="missingSharedHymns" class="mx-auto flex max-w-xl items-center justify-between gap-3 px-4 py-2">
        <p role="status" class="text-sm">
          {{ missingSharedHymns === 1
            ? 'Um hino do link não está disponível no seu hinário.'
            : `${missingSharedHymns} hinos do link não estão disponíveis no seu hinário.` }}
        </p>
        <button type="button" class="p-2 text-sm underline" @click="missingSharedHymns = 0">
          Fechar
        </button>
      </div>
      <RouterView v-slot="{ Component }">
        <KeepAlive>
          <component :is="Component" />
        </KeepAlive>
      </RouterView>
    </main>

    <BottomNav />
  </div>
</template>
