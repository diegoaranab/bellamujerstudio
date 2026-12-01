import { expect, test, type Page, type Request } from '@playwright/test';
import { adminPromotionFixture, installConfiguredClubFixture } from './support/club-fixture';

for (const width of [390, 820, 1440]) {
  test(`promotion catalog is read-only and responsive at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await installConfiguredClubFixture(page);
    const mutations: string[] = [];
    page.on('request', request => { if (request.url().includes('/admin/club/promotions') && request.method() !== 'GET') mutations.push(request.method()); });
    await page.goto('/#/admin/club/promociones');
    const nav = page.getByTestId('club-section-nav');
    await expect(nav.getByRole('link', { name: 'Promociones' })).toHaveAttribute('aria-current', 'page');
    await expect(page.getByRole('heading', { name: adminPromotionFixture[0].title })).toBeVisible();
    await expect(page.getByText(adminPromotionFixture[0].description)).toBeVisible();
    await expect(page.getByText('Activa', { exact: true })).toBeVisible();
    await expect(page.getByText('Inactiva', { exact: true })).toBeVisible();
    await expect(page.getByText('Horarios de Ciudad de México')).toBeVisible();
    await expect(page.locator('time')).toHaveCount(4);
    const promotionsHeading = page.getByRole('heading', { name: 'Promociones' });
    await expect(promotionsHeading).toBeFocused();
    await expect(promotionsHeading).toHaveCSS('outline-style', 'none');
    await expect(page.getByRole('button', { name: /nueva promoción|crear|editar|eliminar|activar|desactivar|guardar|publicar/i })).toHaveCount(0);
    const widths = await page.evaluate(() => [document.body.scrollWidth, document.documentElement.scrollWidth, document.documentElement.clientWidth]);
    expect(widths[0]).toBeLessThanOrEqual(widths[2]); expect(widths[1]).toBeLessThanOrEqual(widths[2]);
    await evidence(page, '01-disabled-catalog', width);
    await nav.getByRole('link', { name: 'Clientas' }).focus();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/#\/admin\/club\/clientas$/);
    expect(mutations).toEqual([]);
  });
}

test('retry can be reached and activated with the keyboard', async ({ page }) => {
  await installConfiguredClubFixture(page);
  let attempts = 0;
  await page.route('**/__club_fixture__/admin/club/promotions', async route => {
    if (++attempts === 1) await route.fulfill({ status: 500, body: '{}' });
    else await route.fallback();
  });
  await page.goto('/#/admin/club/promociones');
  await expect(page.getByRole('alert')).toBeVisible();
  await page.getByRole('heading', { name: 'Promociones' }).focus();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'Reintentar' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: adminPromotionFixture[0].title })).toBeVisible();
  expect(attempts).toBe(2);
});

for (const width of [390, 820, 1440]) {
  test(`creates a promotion when explicitly enabled at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await installConfiguredClubFixture(page, { promotionMutations: true });
    const mutations: string[] = [];
    let reads = 0;
    page.on('request', request => { if (request.url().includes('/admin/club/promotions')) { if (request.method() !== 'GET') mutations.push(request.method()); else reads++; } });
    await page.goto('/#/admin/club/promociones');
    const newButton = page.getByRole('button', { name: 'Nueva promoción' });
    await newButton.focus();
    await expect(newButton).toHaveCSS('outline-style', 'solid');
    await newButton.click();
    await expect(page.getByLabel('Estado')).toHaveValue('');
    await page.getByLabel('Título', { exact: true }).fill('Promoción nueva');
    await page.getByLabel('Descripción').fill('Una descripción');
    await page.getByLabel('Estado').selectOption('active');
    await page.getByLabel('Inicio').fill('2026-12-01T10:00');
    await page.getByLabel('Fin').fill('2026-12-02T10:00');
    const request = page.waitForRequest(r => r.url().includes('/admin/club/promotions') && r.method() === 'POST');
    await page.getByRole('button', { name: 'Crear promoción' }).click();
    const sent = await request;
    expect(sent.headers()['idempotency-key']).toBeTruthy();
    expect(sent.postDataJSON()).toEqual({ title: 'Promoción nueva', description: 'Una descripción', status: 'active', startsAtLocal: '2026-12-01T10:00', endsAtLocal: '2026-12-02T10:00' });
    await expect(page.getByRole('status').filter({ hasText: 'Promoción creada' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Promoción nueva' })).toBeVisible();
    expect(reads).toBeGreaterThanOrEqual(2);
    const widths = await page.evaluate(() => [document.body.scrollWidth, document.documentElement.scrollWidth, document.documentElement.clientWidth]);
    expect(widths[0]).toBeLessThanOrEqual(widths[2]); expect(widths[1]).toBeLessThanOrEqual(widths[2]);
    expect(mutations).toEqual(['POST']);
  });
}

const promotionPath = '/__club_fixture__/admin/club/promotions';
const authenticatedFixture = 'Bearer playwright-club-fixture-token';
const unresolvedMarker = 'bella-mujer.promotion-write-fence.v1';
const evidenceDir = 'test-results/phase7a4c2/screenshots';
const clubPromotionsUrl = '/#/admin/club/promociones';

async function expectReflow(page: Page) {
  const fits = await page.evaluate(() =>
    document.documentElement.scrollWidth === document.documentElement.clientWidth &&
    (!document.querySelector('dialog[open]') ||
      document.querySelector('dialog[open]')!.scrollWidth === document.querySelector('dialog[open]')!.clientWidth),
  );
  expect(fits).toBe(true);
}

async function evidence(page: Page, name: string, width: number) {
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await expectReflow(page);
  await page.screenshot({ path: `${evidenceDir}/${name}-${width}.png`, animations: 'disabled' });
}

async function fillCreation(page: Page, title: string) {
  await page.getByRole('button', { name: 'Nueva promoción' }).click();
  await page.getByLabel('Título', { exact: true }).fill(title);
  await page.getByLabel('Descripción').fill('Contenido de la promoción de prueba.');
  await page.getByLabel('Estado').selectOption('active');
  await page.getByLabel('Inicio').fill('2026-12-01T10:00');
  await page.getByLabel('Fin').fill('2026-12-02T10:00');
}

const exactPromotion = (request: Request, method: string, id = '') =>
  new URL(request.url()).pathname === promotionPath + (id ? '/' + id : '') &&
    request.method() === method;

for (const width of [390, 820, 1440]) {
  test.describe(`promotion mutation visual evidence at ${width}px`, () => {
    test.use({ timezoneId: 'Asia/Tokyo', viewport: { width, height: 900 } });

    test('captures enabled catalog, create, edit and status/delete confirmations', async ({ page }) => {
      const [active, inactive] = adminPromotionFixture;
      await installConfiguredClubFixture(page, { promotionMutations: true });
      await page.goto(clubPromotionsUrl);
      const edit = page.getByRole('button', { name: 'Editar ' + inactive.title });
      await expect(edit).toBeVisible();
      expect((await edit.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      await evidence(page, '02-enabled-catalog', width);

      const newButton = page.getByRole('button', { name: 'Nueva promoción' });
      await newButton.focus();
      await page.keyboard.press('Enter');
      await expect(page.getByLabel('Título', { exact: true })).toBeFocused();
      await page.getByRole('heading', { name: 'Nueva promoción' }).evaluate(node => {
        node.scrollIntoView({ block: 'start' });
      });
      await evidence(page, '03-create', width);
      await page.getByRole('button', { name: 'Cancelar', exact: true }).click();
      await expect(newButton).toBeFocused();

      await edit.click();
      await expect(page.getByLabel('Inicio')).toHaveValue('2026-09-01T09:00');
      await expect(page.getByLabel('Fin')).toHaveValue('2026-10-01T09:00');
      await page.getByRole('heading', { name: 'Editar promoción' }).evaluate(node => {
        node.scrollIntoView({ block: 'start' });
      });
      await evidence(page, '04-edit', width);
      await page.getByLabel('Estado').selectOption('active');
      await page.getByLabel('Título', { exact: true }).fill('Beneficio renovado');
      const save = page.getByRole('button', { name: 'Guardar cambios' });
      await save.click();
      const modal = page.getByRole('dialog');
      await expect(modal).toHaveAccessibleName('Activar promoción');
      const safe = modal.getByRole('button', { name: 'Cancelar' });
      await expect(safe).toBeFocused();
      await page.keyboard.press('Tab');
      await expect(modal.getByRole('button', { name: 'Activar promoción' })).toBeFocused();
      await page.keyboard.press('Shift+Tab');
      await expect(safe).toBeFocused();
      await evidence(page, '05-activation', width);
      await page.keyboard.press('Escape');
      await expect(modal).toHaveCount(0);
      await expect(save).toBeFocused();
      await expect(page.getByLabel('Título', { exact: true })).toHaveValue('Beneficio renovado');
      await page.getByRole('button', { name: 'Cancelar', exact: true }).click();
      await expect(edit).toBeFocused();

      await page.getByRole('button', { name: 'Editar ' + active.title }).click();
      await page.getByLabel('Estado').selectOption('inactive');
      await save.click();
      await expect(modal).toHaveAccessibleName('Desactivar promoción');
      await evidence(page, '06-deactivation', width);
      await page.keyboard.press('Escape');
      await page.getByRole('button', { name: 'Cancelar', exact: true }).click();

      const remove = page.getByRole('button', { name: 'Eliminar ' + inactive.title });
      await remove.click();
      await expect(modal).toContainText(inactive.title);
      await expect(modal).toContainText('permanente e irreversible');
      await expect(safe).toBeFocused();
      await evidence(page, '07-delete', width);
      await safe.click();
      await expect(remove).toBeFocused();
    });

    test('captures stale edit review and uncertain deletion', async ({ page }) => {
      const inactive = adminPromotionFixture[1];
      const detail = `**${promotionPath}/${inactive.promotionId}`;
      const current = { ...inactive, title: 'Título actualizado en otra sesión', updatedAtISO: '2026-10-04T12:00:00.000Z' };
      let reads = 0;
      let writes = 0;
      await installConfiguredClubFixture(page, { promotionMutations: true });
      await page.route(detail, async route => {
        if (route.request().method() === 'PATCH') {
          writes++;
          await route.fulfill({ status: 409, json: { error: 'PROMOTION_CONFLICT' } });
        } else if (route.request().method() === 'DELETE') {
          writes++;
          await route.fulfill({ status: 502, json: { error: 'SERVER_ERROR' } });
        } else if (++reads === 1) {
          await route.fulfill({ status: 503, json: { error: 'SERVER_ERROR' } });
        } else {
          await route.fulfill({ json: { promotion: current } });
        }
      });
      await page.goto(clubPromotionsUrl);
      await page.getByRole('button', { name: 'Editar ' + inactive.title }).click();
      await page.getByLabel('Descripción').fill('Descripción propuesta tras la revisión.');
      await page.getByRole('button', { name: 'Guardar cambios' }).click();
      await expect(page.getByRole('heading', { name: 'La promoción cambió' })).toBeFocused();
      await expect(page.getByLabel('Descripción')).toHaveValue('Descripción propuesta tras la revisión.');
      const consult = page.getByRole('button', { name: 'Consultar versión actual' });
      await consult.click();
      await expect(page.getByText('No fue posible procesar la solicitud del Club. Intenta de nuevo.')).toBeVisible();
      await consult.click();
      await expect(page.getByRole('heading', { name: 'Versión actual del servidor' })).toBeVisible();
      await evidence(page, '08-conflict', width);
      await page.getByRole('button', { name: 'Conservar mis cambios sobre esta versión' }).click();
      await expect(page.getByLabel('Título', { exact: true })).toHaveValue(current.title);
      await expect(page.getByLabel('Descripción')).toHaveValue('Descripción propuesta tras la revisión.');
      expect(writes).toBe(1);
      await page.getByRole('button', { name: 'Cancelar', exact: true }).click();

      await page.getByRole('button', { name: 'Eliminar ' + inactive.title }).click();
      await page.getByRole('dialog').getByRole('button', { name: 'Eliminar promoción' }).click();
      await expect(page.getByRole('heading', { name: 'Resultado pendiente de verificar' })).toBeFocused();
      await expect(page.getByRole('heading', { name: inactive.title })).toBeVisible();
      await consult.click();
      await expect(page.getByRole('heading', { name: 'Versión actual del servidor' })).toBeVisible();
      await evidence(page, '09-uncertain', width);
      await page.getByRole('button', { name: 'Cancelar eliminación' }).click();
      expect(writes).toBe(2);
    });
  });
}

test('sends intended inactive edits, paired schedule and combined status after one confirmation', async ({ page }) => {
  const inactive = adminPromotionFixture[1];
  const writes: Request[] = [];
  await installConfiguredClubFixture(page, { promotionMutations: true });
  page.on('request', request => { if (exactPromotion(request, 'PATCH', inactive.promotionId)) writes.push(request); });
  await page.goto(clubPromotionsUrl);
  const edit = page.getByRole('button', { name: 'Editar ' + inactive.title });
  await edit.click();
  const save = page.getByRole('button', { name: 'Guardar cambios' });
  await save.click();
  await expect(page.getByText('No hay cambios para guardar.')).toBeVisible();
  expect(writes).toHaveLength(0);
  await page.getByLabel('Descripción').fill('Contenido revisado.');
  await save.click();
  await expect(page.getByText('Cambios guardados.')).toBeVisible();
  expect(writes[0].headers().authorization).toBe(authenticatedFixture);
  expect(writes[0].postDataJSON()).toEqual({ expectedUpdatedAtISO: inactive.updatedAtISO, description: 'Contenido revisado.' });

  await edit.click();
  await page.getByLabel('Fin').fill('2026-10-02T09:30');
  await save.click();
  await expect(page.getByText('Cambios guardados.')).toBeVisible();
  expect(writes[1].postDataJSON()).toEqual({
    expectedUpdatedAtISO: '2026-10-02T12:00:00.001Z', startsAtLocal: '2026-09-01T09:00', endsAtLocal: '2026-10-02T09:30',
  });
  await expect(page.locator('time[datetime="2026-10-02T15:30:00.000Z"]')).toHaveCount(2);

  await edit.click();
  await page.getByLabel('Título', { exact: true }).fill('Promoción configurada como activa');
  await page.getByLabel('Estado').selectOption('active');
  await save.click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('Se actualizará el contenido');
  await expect(dialog).toContainText('podrá mostrarse');
  expect(writes).toHaveLength(2);
  await dialog.getByRole('button', { name: 'Activar promoción' }).click();
  await expect(page.getByRole('heading', { name: 'Promoción configurada como activa' })).toBeVisible();
  expect(writes[2].postDataJSON()).toEqual({
    expectedUpdatedAtISO: '2026-10-02T12:00:00.002Z', title: 'Promoción configurada como activa', status: 'active',
  });

  await page.getByRole('button', { name: 'Editar Promoción configurada como activa' }).click();
  await page.getByLabel('Fin').fill('2026-10-03T09:30');
  await save.click();
  await expect(dialog).toContainText('Se actualizará el periodo de vigencia');
  await expect(dialog).toContainText('pueden afectar');
  await page.keyboard.press('Escape');
  expect(writes).toHaveLength(3);
  await page.getByLabel('Estado').selectOption('inactive');
  await save.click();
  await dialog.getByRole('button', { name: 'Desactivar promoción' }).click();
  await expect(page.getByText('Cambios guardados.')).toBeVisible();
  expect(writes[3].postDataJSON()).toEqual({
    expectedUpdatedAtISO: '2026-10-02T12:00:00.003Z', status: 'inactive',
    startsAtLocal: '2026-09-01T09:00', endsAtLocal: '2026-10-03T09:30',
  });
});

test('requires renewed confirmation after a stale DELETE and waits for the server response', async ({ page }) => {
  const inactive = adminPromotionFixture[1];
  const current = { ...inactive, title: 'Beneficio revisado', updatedAtISO: '2026-10-04T12:00:00.000Z' };
  const writes: Request[] = [];
  let unhold!: () => void;
  const held = new Promise<void>(resolve => { unhold = resolve; });
  let deleted = false;
  await installConfiguredClubFixture(page, { promotionMutations: true });
  await page.route(`**${promotionPath}`, async route => {
    if (deleted && route.request().method() === 'GET') {
      await route.fulfill({ json: { items: [adminPromotionFixture[0]] } });
    } else await route.fallback();
  });
  await page.route(`**${promotionPath}/${inactive.promotionId}`, async route => {
    if (route.request().method() === 'GET') {
      await route.fulfill({ json: { promotion: current } });
      return;
    }
    writes.push(route.request());
    if (writes.length === 1) {
      await route.fulfill({ status: 409, json: { error: 'PROMOTION_CONFLICT' } });
      return;
    }
    await held;
    deleted = true;
    await route.fulfill({ json: { deleted: true, promotionId: inactive.promotionId } });
  });
  await page.goto(clubPromotionsUrl);
  await page.getByRole('button', { name: 'Eliminar ' + inactive.title }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Eliminar promoción' }).click();
  await page.getByRole('button', { name: 'Consultar versión actual' }).click();
  await page.getByRole('button', { name: 'Revisar para eliminar' }).click();
  await expect(dialog).toContainText(current.title);
  expect(writes).toHaveLength(1);
  await dialog.getByRole('button', { name: 'Eliminar promoción' }).click();
  await expect(page.getByText('Eliminando promoción…')).toBeVisible();
  await expect(page.getByRole('heading', { name: inactive.title })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Editar ' + inactive.title })).toBeDisabled();
  unhold();
  await expect(page.getByText('Promoción eliminada.')).toBeVisible();
  await expect(page.getByRole('heading', { name: inactive.title })).toHaveCount(0);
  expect(writes.map(request => request.postDataJSON())).toEqual([
    { expectedUpdatedAtISO: inactive.updatedAtISO },
    { expectedUpdatedAtISO: current.updatedAtISO },
  ]);
  expect(writes.every(request => request.headers().authorization === authenticatedFixture)).toBe(true);
});

test('keeps the exact creation attempt across Club and non-Club navigation', async ({ page }) => {
  let finish!: () => void;
  const sent: Request[] = [];
  await installConfiguredClubFixture(page, {
    promotionMutations: true,
    loseCreateResponse: () => new Promise(resolve => { finish = resolve; }),
  });
  page.on('request', request => { if (exactPromotion(request, 'POST')) sent.push(request); });
  await page.goto(clubPromotionsUrl);
  const title = 'Creación ante respuesta perdida';
  await fillCreation(page, title);
  const create = page.getByRole('button', { name: 'Crear promoción' });
  await create.evaluate(button => { (button as HTMLButtonElement).click(); (button as HTMLButtonElement).click(); });
  await expect(page.getByText('Creando promoción…')).toBeVisible();
  await expect.poll(() => sent.length).toBe(1);
  await page.getByTestId('club-section-nav').getByRole('link', { name: 'Clientas' }).click();
  await expect(page).toHaveURL(/club\/clientas$/);
  await page.evaluate(() => { location.hash = '#/admin/tarjetas-regalo'; });
  await expect(page).toHaveURL(/admin\/tarjetas-regalo$/);
  await page.evaluate(() => { location.hash = '#/admin/club/promociones'; });
  await expect(page.getByText('Creando promoción…')).toBeVisible();
  await expect(page.getByLabel('Título', { exact: true })).toHaveValue(title);
  expect(sent).toHaveLength(1);
  await expect.poll(() => !!finish).toBe(true);
  finish();
  await page.getByRole('button', { name: 'Reintentar creación' }).click();
  await expect(page.getByText('Promoción creada.')).toBeVisible();
  await expect(page.getByRole('heading', { name: title })).toHaveCount(1);
  expect(sent).toHaveLength(2);
  expect(sent[0].headers().authorization).toBe(authenticatedFixture);
  expect(sent[1].headers()['idempotency-key']).toBe(sent[0].headers()['idempotency-key']);
  expect(sent[1].postData()).toBe(sent[0].postData());
  expect(await page.evaluate(key => localStorage.getItem(key), unresolvedMarker)).toBeNull();
});

test('an abandoned creation protects a different tab and a reloaded page without leaking the attempt', async ({ page, context }) => {
  let release!: () => void;
  let writes = 0;
  await installConfiguredClubFixture(page, {
    promotionMutations: true, loseCreateResponse: () => new Promise(resolve => { release = resolve; }),
  });
  page.on('request', request => { if (exactPromotion(request, 'POST')) writes++; });
  await page.goto(clubPromotionsUrl);
  await fillCreation(page, 'Creación solo de la primera pestaña');
  await page.getByRole('button', { name: 'Crear promoción' }).click();
  await expect.poll(() => typeof release).toBe('function');
  release();
  await expect(page.getByRole('button', { name: 'Reintentar creación' })).toBeVisible();

  const second = await context.newPage();
  await installConfiguredClubFixture(second, { promotionMutations: true });
  second.on('request', request => { if (exactPromotion(request, 'POST')) writes++; });
  await second.goto(clubPromotionsUrl);
  await expect(second.getByText('Cambios bloqueados en este navegador')).toBeVisible();
  await expect(second.getByRole('button', { name: 'Reintentar creación' })).toHaveCount(0);
  await expect(second.getByRole('button', { name: 'Nueva promoción' })).toHaveCount(0);
  await page.reload();
  await expect(page.getByText('Cambios bloqueados en este navegador')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Reintentar creación' })).toHaveCount(0);
  await page.close();
  await second.reload();
  await expect(second.getByText('Cambios bloqueados en este navegador')).toBeVisible();
  await expect(second.getByLabel('Título', { exact: true })).toHaveCount(0);
  expect(writes).toBe(1);
});

test('distinguishes an ambiguous update, a missing row and a failed catalog refresh', async ({ page }) => {
  const inactive = adminPromotionFixture[1];
  const detail = `**${promotionPath}/${inactive.promotionId}`;
  const current = { ...inactive, description: 'Cambio confirmado por lectura', updatedAtISO: '2026-10-05T12:00:00.000Z' };
  let stage: 'start' | 'uncertain' | 'missing' | 'saved' = 'start';
  let writes = 0;
  await installConfiguredClubFixture(page, { promotionMutations: true });
  await page.route(`**${promotionPath}`, async route => {
    if (stage === 'saved') await route.fulfill({ status: 503, json: { error: 'SERVER_ERROR' } });
    else await route.fulfill({ json: { items: [adminPromotionFixture[0], stage === 'start' ? inactive : current] } });
  });
  await page.route(detail, async route => {
    if (route.request().method() === 'GET') {
      await route.fulfill({ json: { promotion: current } });
      return;
    }
    writes++;
    if (stage === 'start') {
      stage = 'uncertain';
      await route.fulfill({ json: { unexpected: true } });
    } else if (stage === 'uncertain') {
      stage = 'missing';
      await route.fulfill({ status: 404, json: { error: 'PROMOTION_NOT_FOUND' } });
    } else {
      stage = 'saved';
      await route.fulfill({ json: { promotion: { ...current, description: 'Segundo cambio' } } });
    }
  });
  await page.goto(clubPromotionsUrl);
  const edit = page.getByRole('button', { name: 'Editar ' + inactive.title });
  const save = page.getByRole('button', { name: 'Guardar cambios' });
  await edit.click();
  await page.getByLabel('Descripción').fill(current.description);
  await save.click();
  await page.getByRole('button', { name: 'Consultar versión actual' }).click();
  await expect(page.getByRole('heading', { name: 'Versión actual del servidor' })).toBeVisible();
  await expect(page.getByText('Cambios guardados.')).toHaveCount(0);
  await page.getByRole('button', { name: 'Conservar mis cambios sobre esta versión' }).click();
  await save.click();
  await expect(page.getByText('No hay cambios para guardar.')).toBeVisible();
  expect(writes).toBe(1);
  await page.getByLabel('Descripción').fill('Segundo cambio');
  await save.click();
  await expect(page.getByText('La promoción ya no existe. Se actualizará el catálogo.')).toBeVisible();

  await edit.click();
  await page.getByLabel('Descripción').fill('Segundo cambio');
  await save.click();
  await expect(page.getByText('Cambios guardados.')).toBeVisible();
  await expect(page.getByText('Vigencia confirmada', { exact: false })).toBeVisible();
  await expect(page.getByRole('alert')).toContainText('No pudimos actualizar el catálogo.');
  expect(writes).toBe(3);
});

test('requires a read after a lost DELETE response and describes absence without attributing the delete', async ({ page }) => {
  const promotion = adminPromotionFixture[1];
  let writes = 0;
  let reads = 0;
  await installConfiguredClubFixture(page, { promotionMutations: true });
  await page.route(`**${promotionPath}`, async route => {
    if (writes) await route.fulfill({ json: { items: [adminPromotionFixture[0]] } });
    else await route.fallback();
  });
  await page.route(`**${promotionPath}/${promotion.promotionId}`, async route => {
    if (route.request().method() === 'DELETE') {
      writes++;
      await route.abort('failed');
    } else {
      reads++;
      await route.fulfill({ status: 404, json: { error: 'PROMOTION_NOT_FOUND' } });
    }
  });
  await page.goto(clubPromotionsUrl);
  await page.getByRole('button', { name: 'Eliminar ' + promotion.title }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Eliminar promoción' }).click();
  await expect(page.getByRole('heading', { name: promotion.title })).toBeVisible();
  await page.getByRole('button', { name: 'Consultar versión actual' }).click();
  await page.getByRole('button', { name: 'Volver al catálogo' }).click();
  await expect(page.getByText('La promoción ya no existe en el catálogo.')).toBeVisible();
  await expect(page.getByRole('heading', { name: promotion.title })).toHaveCount(0);
  await expect(page.getByText('Promoción eliminada.')).toHaveCount(0);
  expect([writes, reads]).toEqual([1, 1]);
});

for (const method of ['PATCH', 'DELETE'] as const) {
  test(`keeps ${method} recovery guarded after an uncertain retry conflicts`, async ({ page, context }) => {
    const promotion = adminPromotionFixture[1];
    const writes: Request[] = [];
    await installConfiguredClubFixture(page, { promotionMutations: true });
    await page.route(`**${promotionPath}/${promotion.promotionId}`, async route => {
      if (route.request().method() === 'GET') {
        await route.fulfill({ json: { promotion } });
      } else {
        writes.push(route.request());
        if (writes.length === 1) await route.abort('failed');
        else await route.fulfill({ status: 409, json: { error: 'PROMOTION_CONFLICT' } });
      }
    });
    await page.goto(clubPromotionsUrl);
    if (method === 'PATCH') {
      await page.getByRole('button', { name: 'Editar ' + promotion.title }).click();
      await page.getByLabel('Descripción').fill('Cambio pendiente');
      await page.getByRole('button', { name: 'Guardar cambios' }).click();
    } else {
      await page.getByRole('button', { name: 'Eliminar ' + promotion.title }).click();
      await page.getByRole('dialog').getByRole('button', { name: 'Eliminar promoción' }).click();
    }
    await expect(page.getByRole('heading', { name: 'Resultado pendiente de verificar' })).toBeVisible();
    const marker = await page.evaluate(key => localStorage.getItem(key), unresolvedMarker);
    expect(marker).toBeTruthy();
    await page.getByRole('button', { name: 'Consultar versión actual' }).click();
    await page.getByRole('button', { name: 'Revisar otro intento' }).click();
    await page.getByRole('dialog').getByRole('button', { name: method === 'PATCH' ? 'Guardar cambios' : 'Eliminar promoción' }).click();
    await expect(page.getByRole('heading', { name: 'Resultado pendiente de verificar' })).toBeVisible();
    await page.getByRole('button', { name: 'Consultar versión actual' }).click();
    await expect(page.getByRole('button', { name: 'Revisar otro intento' })).toBeVisible();
    await expect(page.getByRole('button', { name: /Descartar mis cambios|Cancelar eliminación|Conservar mis cambios sobre esta versión|Revisar para eliminar/ })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Eliminar ' + promotion.title })).toBeDisabled();
    expect(await page.evaluate(key => localStorage.getItem(key), unresolvedMarker)).toBe(marker);
    const second = await context.newPage();
    await installConfiguredClubFixture(second, { promotionMutations: true });
    await second.goto(clubPromotionsUrl);
    await expect(second.getByText('Cambios bloqueados en este navegador')).toBeVisible();
    expect(writes).toHaveLength(2);
    expect(writes.map(request => request.method())).toEqual([method, method]);
    expect(writes[1].postDataJSON()).toEqual(writes[0].postDataJSON());
    expect(writes[0].postDataJSON().expectedUpdatedAtISO).toBe(promotion.updatedAtISO);
  });
}

test('shows an authentication rejection without reporting a successful save', async ({ page }) => {
  const promotion = adminPromotionFixture[1];
  await installConfiguredClubFixture(page, { promotionMutations: true });
  await page.route(`**${promotionPath}/${promotion.promotionId}`, async route => {
    await route.fulfill({ status: 401, json: { error: 'UNAUTHORIZED' } });
  });
  await page.goto(clubPromotionsUrl);
  await page.getByRole('button', { name: 'Editar ' + promotion.title }).click();
  await page.getByLabel('Descripción').fill('Borrador retenido');
  await page.getByRole('button', { name: 'Guardar cambios' }).click();
  await expect(page.getByRole('alert')).toContainText('Tu sesión no permite administrar el Club.');
  await expect(page.getByLabel('Descripción')).toHaveValue('Borrador retenido');
  await expect(page.getByText('Cambios guardados.')).toHaveCount(0);
});


test('updates only reconciled draft fields after an explicit PATCH conflict review', async ({ page }) => {
  const initial = adminPromotionFixture[1];
  const current = { ...initial, title: 'Título externo', updatedAtISO: '2026-10-03T12:00:00.000Z' };
  const saved = { ...current, description: 'Texto revisado', updatedAtISO: '2026-10-03T12:00:01.000Z' };
  const requests: Request[] = [];
  await installConfiguredClubFixture(page, { promotionMutations: true });
  await page.route(`**${promotionPath}`, async route => {
    const item = requests.length === 0 ? initial : requests.length === 1 ? current : saved;
    await route.fulfill({ json: { items: [item] } });
  });
  await page.route(`**${promotionPath}/${initial.promotionId}`, async route => {
    if (route.request().method() === 'GET') {
      await route.fulfill({ json: { promotion: current } });
      return;
    }
    requests.push(route.request());
    if (requests.length === 1) await route.fulfill({ status: 409, json: { error: 'PROMOTION_CONFLICT' } });
    else await route.fulfill({ json: { promotion: saved } });
  });
  await page.goto(clubPromotionsUrl);
  await page.getByRole('button', { name: 'Editar ' + initial.title }).click();
  await page.getByLabel('Descripción').fill(saved.description);
  const save = page.getByRole('button', { name: 'Guardar cambios' });
  await save.click();
  await page.getByRole('button', { name: 'Consultar versión actual' }).click();
  await page.getByRole('button', { name: 'Conservar mis cambios sobre esta versión' }).click();
  await expect(page.getByLabel('Título', { exact: true })).toHaveValue(current.title);
  await expect(page.getByLabel('Descripción')).toHaveValue(saved.description);
  expect(requests).toHaveLength(1);
  await save.click();
  await expect(page.getByText('Cambios guardados.')).toBeVisible();
  await expect(page.getByRole('heading', { name: saved.title })).toBeVisible();
  expect(requests.map(request => request.postDataJSON())).toEqual([
    { expectedUpdatedAtISO: initial.updatedAtISO, description: saved.description },
    { expectedUpdatedAtISO: current.updatedAtISO, description: saved.description },
  ]);
  expect(requests.every(request => exactPromotion(request, 'PATCH', initial.promotionId) &&
    request.headers().authorization === authenticatedFixture)).toBe(true);
});
