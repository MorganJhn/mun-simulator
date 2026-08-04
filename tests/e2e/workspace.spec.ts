import { test, expect, type Page } from '@playwright/test';

async function createRun(page:Page,seed?:string):Promise<{id:string;seed:string}> {
  await page.goto('/#runs');
  if(seed)await page.getByLabel('Seed').fill(seed);
  const created=page.waitForResponse((response)=>response.url().endsWith('/api/v1/runs')&&response.request().method()==='POST'&&response.status()===201);
  await page.getByRole('button',{name:'Create run'}).click();
  const response=await created;
  expect(response.ok()).toBe(true);
  return response.json() as Promise<{id:string;seed:string}>;
}

test('shows the precision observer controls',async({page})=>{
  await page.goto('/');
  await expect(page.getByRole('button',{name:'Open MUN Harness workspace'})).toBeVisible();
  await page.getByRole('button',{name:'Runs'}).click();
  await expect(page).toHaveURL(/#runs$/);
  await expect(page.getByRole('heading',{name:'Runs',exact:true})).toBeVisible();
  await page.getByLabel('Seed').fill('browser-seed');
  const created=page.waitForResponse((response)=>response.url().endsWith('/api/v1/runs')&&response.request().method()==='POST'&&response.status()===201);
  await page.getByRole('button',{name:'Create run'}).click();
  const response=await created;expect(response.ok()).toBe(true);expect(await response.json()).toMatchObject({seed:'browser-seed'});
  await page.getByRole('button',{name:'Inspector'}).click();
  await expect(page.getByText('browser-seed',{exact:true})).toBeVisible();
  await expect(page.getByText('United Nations General Assembly First Committee')).toBeVisible();
  await expect(page.getByRole('button',{name:'Advance Event'})).toBeEnabled();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('saves provider and simulation defaults in Settings',async({page})=>{
  await page.goto('/');
  await page.getByRole('button',{name:'Settings'}).click();
  await expect(page.getByRole('heading',{name:'Settings'})).toBeVisible();
  await expect(page.getByText(/Provider (ready|key missing)/)).toBeVisible();
  await page.getByLabel('Provider model').fill('deepseek-v4-flash');
  await page.getByLabel('Provider concurrency').fill('1');
  await page.getByRole('button',{name:'Save defaults'}).click();
  await expect(page.getByText('Defaults saved for new runs.')).toBeVisible();
});

test('supports historical navigation and return to the live run',async({page})=>{
  const run=await createRun(page);
  const command=await page.request.post(`/api/v1/runs/${run.id}/commands`,{headers:{'Idempotency-Key':`browser-step-${run.id}`},data:{commandId:`browser-step-${run.id}`,type:'advance_one_step'}});
  expect(command.status()).toBe(200);
  const second=await page.request.post(`/api/v1/runs/${run.id}/commands`,{headers:{'Idempotency-Key':`browser-step-2-${run.id}`},data:{commandId:`browser-step-2-${run.id}`,type:'advance_one_step'}});
  expect(second.status()).toBe(200);
  await page.reload();
  await expect(page.getByText('STEP 2')).toBeVisible();
  await page.getByRole('button',{name:/agent/}).click();
  await page.getByRole('button',{name:/all/}).click();
  await page.locator('.event-row').last().click();
  await expect(page.locator('.header-run-status')).toContainText('Historical');
  await page.getByRole('button',{name:'Return Live'}).click();
  await page.getByRole('button',{name:'Back'}).click();
  await expect(page.locator('.header-run-status')).toContainText('Historical');
  await page.getByRole('button',{name:'Return Live'}).click();
  await expect(page.locator('.header-run-status')).not.toContainText('Historical');
});

test('uses the public transcript endpoint and keeps the compact view within the viewport',async({page})=>{
  await page.setViewportSize({width:1024,height:900});
  await createRun(page);
  const publicResponse=page.waitForResponse((response)=>response.url().includes('/transcript')&&response.status()===200);
  await page.getByRole('button',{name:'Omniscient Debug'}).click();
  const body=await (await publicResponse).json() as Array<{visibility:string}>;
  expect(body.every((event)=>event.visibility==='public')).toBe(true);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('shows API-backed inspector views',async({page})=>{
  await createRun(page);
  await page.getByRole('button',{name:'Inspector'}).click();
  await page.getByRole('tab',{name:'Context'}).click();
  await expect(page.getByRole('heading',{name:'Context load'})).toBeVisible();
  await page.getByRole('tab',{name:'Delegates'}).click();
  await expect(page.getByRole('button',{name:/China.*0.*speeches/})).toBeVisible();
  await page.getByRole('tab',{name:'Calls'}).click();
  await expect(page.getByText('No provider invocations are committed.')).toBeVisible();
});

test('shows the factual committee floor and opens delegate detail',async({page})=>{
  await createRun(page);
  const floor=page.getByRole('region',{name:'Committee floor'});
  await expect(floor).toBeVisible();
  await expect(floor.getByRole('button')).toHaveCount(5);
  await floor.getByRole('button',{name:/India/}).click();
  await expect(page.getByRole('tab',{name:'Delegates'})).toHaveAttribute('aria-selected','true');
  await expect(page.getByRole('heading',{name:'India'})).toBeVisible();
});

test('opens the command menu from the keyboard and navigates to settings',async({page})=>{
  await page.goto('/');
  await page.keyboard.press('Control+k');
  const dialog=page.getByRole('dialog',{name:'Available actions'});
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button',{name:'Open settings'}).click();
  await expect(page).toHaveURL(/#settings$/);
  await expect(page.getByRole('heading',{name:'Settings'})).toBeVisible();
});

test('shows responsive event and inspector panel controls',async({page})=>{
  await page.setViewportSize({width:1024,height:900});
  await page.goto('/');
  await expect(page.getByRole('button',{name:'Events'})).toBeVisible();
  await page.getByRole('button',{name:'Inspector'}).click();
  await expect(page.getByRole('complementary',{name:'Inspector'})).toBeVisible();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});
