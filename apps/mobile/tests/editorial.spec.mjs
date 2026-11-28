import { test, expect } from '@playwright/test';

const newHymnId = '51cfde53-5391-49fe-91ee-ecb8ee1e4bfa';

test('worship links preserve hymn IDs across renumbering and include unnumbered hymns', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));

  await page.goto('/');
  const search = page.getByPlaceholder('Buscar por número, título ou trecho...');
  await expect(search).toBeVisible();

  const { seed, numberedTitle, unnumberedTitle } = await page.evaluate(async (newId) => {
    const { useHymnsStore } = await import('/src/stores/hymnsStore.ts');
    const { encodeWorshipSeed } = await import('/src/services/worshipShare.ts');
    const { localDb } = await import('/src/db/localDatabase.ts');
    const store = useHymnsStore();
    const unnumbered = store.hymnsById.get('396');
    if (unnumbered.number !== null) throw new Error('Preload should include the unnumbered hymn');

    const version = store.localVersion + 1;
    await localDb.hymns.update('145', { number: 464, version });
    await localDb.hymns.put({
      id: newId,
      number: 396,
      title: 'Novo Hino Editorial',
      version,
      sections: [{ type: 'verse', number: 1, lines: ['Verso de teste'] }],
    });
    const { setStoredLocalVersion, setStoredWorshipIds, setStoredLastHymnId, setStoredFavoriteIds } =
      await import('/src/services/preferences.ts');
    await Promise.all([
      setStoredLocalVersion(version),
      setStoredWorshipIds(['145']),
      setStoredLastHymnId('145'),
      setStoredFavoriteIds(['145']),
    ]);
    return {
      seed: encodeWorshipSeed([newId, '396', '145']),
      numberedTitle: store.hymnsById.get('145').title,
      unnumberedTitle: unnumbered.title,
    };
  }, newHymnId);

  await page.reload();
  await search.fill('464');
  await expect(page.getByRole('heading', { name: numberedTitle, exact: true })).toBeVisible();
  await search.fill(unnumberedTitle);
  await expect(page.getByRole('heading', { name: unnumberedTitle, exact: true })).toBeVisible();

  const readState = () => page.evaluate(async () => {
    const { useHymnsStore } = await import('/src/stores/hymnsStore.ts');
    const { useFavoritesStore } = await import('/src/stores/favoritesStore.ts');
    const { useWorshipStore } = await import('/src/stores/worshipStore.ts');
    return {
      selected: useHymnsStore().currentHymnId,
      favorite: useFavoritesStore().isFavorite('145'),
      worship: useWorshipStore().worshipIds,
    };
  });
  expect(await readState()).toEqual({ selected: '145', favorite: true, worship: ['145'] });

  await page.goto('/?c=AQMBjAB0AJHVZA'); // Seed v1 for 396, 116 and 145.
  await expect(page.getByRole('status')).toHaveText('Um hino do link não está disponível no seu hinário.');
  await expect(page).toHaveURL(/\/$/);
  expect((await readState()).worship).toEqual(['396', '145']);

  await page.goto('/?c=' + seed);
  await expect(page).toHaveURL(/\/$/);
  expect((await readState()).worship).toEqual([newHymnId, '396', '145']);
  expect(errors).toEqual([]);
});

test('the preload repairs a cache that skipped an unnumbered hymn at the same version', async ({ page }) => {
  await page.goto('/');
  const search = page.getByPlaceholder('Buscar por número, título ou trecho...');
  await expect(search).toBeVisible();

  const title = await page.evaluate(async () => {
    const { localDb } = await import('/src/db/localDatabase.ts');
    const hymn = await localDb.hymns.get('396');
    await localDb.hymns.delete('396');
    return hymn.title;
  });

  await page.reload();
  await search.fill(title);
  await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
});
