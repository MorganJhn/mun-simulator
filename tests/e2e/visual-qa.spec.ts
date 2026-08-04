import { expect, test } from '@playwright/test';

test('captures the production desktop surfaces',async({page})=>{
  await page.setViewportSize({width:1440,height:900});
  await page.goto('/#runs');
  await expect(page.getByRole('heading',{name:'Runs',exact:true})).toBeVisible();
  await page.screenshot({path:'output/playwright/runs-desktop.png',fullPage:true});

  const created=page.waitForResponse((response)=>response.url().endsWith('/api/v1/runs')&&response.request().method()==='POST'&&response.status()===201);
  await page.getByRole('button',{name:'Create run'}).click();
  await created;
  const progressed=page.waitForResponse((response)=>response.url().includes('/commands')&&response.request().method()==='POST'&&response.status()===200);
  await page.getByRole('button',{name:'Run to Pause'}).click();
  await progressed;
  await expect(page.locator('.step-label')).not.toHaveText('STEP 0');
  await expect(page.getByRole('region',{name:'Committee floor'})).toBeVisible();
  await page.screenshot({path:'output/playwright/workspace-desktop.png'});

  await page.getByRole('button',{name:'Settings'}).click();
  await expect(page.getByRole('heading',{name:'Settings'})).toBeVisible();
  await page.screenshot({path:'output/playwright/settings-desktop.png',fullPage:true});
});

test('captures the compact observer with the inspector open',async({page})=>{
  await page.setViewportSize({width:1024,height:900});
  await page.goto('/');
  await page.getByRole('button',{name:'Inspector'}).click();
  await expect(page.getByRole('complementary',{name:'Inspector'})).toBeVisible();
  await page.waitForTimeout(200);
  await page.screenshot({path:'output/playwright/workspace-compact.png'});
});
