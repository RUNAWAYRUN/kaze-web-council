const geminiPicker = 'button[aria-label*="模式选择器"], button[aria-label*="mode picker"]';
const geminiOptions = '[role="menuitemradio"]';
const geminiLevels = '[role="menuitem"]';
const chatThinking = 'main button[aria-pressed]';
const geminiPresets = {
  quick: { model: /\bHydrogen\b/, effort: /^(?:低|Low)(?:\s|$)/i },
  standard: { model: /\bNeon\b/, effort: /^(?:中|Medium)(?:\s|$)/i },
  deep: { model: /\bCarbon\b/, effort: /^(?:高|High)(?:\s|$)/i },
};

function inspectControls({ selector, pattern, flags, click, allowMissing }) {
  const matcher = new RegExp(pattern, flags);
  const controls = [...document.querySelectorAll(selector)].filter(element =>
    element.getClientRects().length && matcher.test(element.innerText.trim()));
  if (allowMissing && controls.length === 0) return null;
  if (controls.length !== 1 || controls[0].disabled || controls[0].getAttribute('aria-disabled') === 'true') {
    throw new Error('Expected one available mode control.');
  }
  const element = controls[0];
  const result = { text: element.innerText.trim(), selected: ['aria-checked', 'aria-pressed'].some(key => element.getAttribute(key) === 'true') };
  if (click) element.click();
  return result;
}

function readControl(tab, selector, matcher, { click = false, allowMissing = false } = {}) {
  return tab.evaluate(inspectControls, {
    arg: { selector, pattern: matcher.source, flags: matcher.flags, click, allowMissing },
    timeoutMs: 4_000,
  });
}

async function openGeminiMenu(tab) {
  await tab.act({ action: 'click', target: { selector: geminiPicker }, timeoutMs: 4_000 });
}

async function configureGemini(tab, depth) {
  if (depth === 'current') {
    const active = await readControl(tab, geminiPicker, /./, { allowMissing: true });
    return { model: active?.text || 'Browser default', thinking: 'Browser default' };
  }
  const { model, effort } = geminiPresets[depth];
  await openGeminiMenu(tab);
  const choice = await readControl(tab, geminiOptions, model);
  if (!choice.selected) {
    await readControl(tab, geminiOptions, model, { click: true });
    await openGeminiMenu(tab);
    if (!(await readControl(tab, geminiOptions, model)).selected) throw new Error('Gemini did not apply the selected model.');
  }
  const levelMenu = /^(?:思考等级|思考級別|思考級別設定|Thinking level)$/i;
  await readControl(tab, geminiLevels, levelMenu, { click: true });
  const level = await readControl(tab, geminiOptions, effort);
  if (!level.selected) {
    await readControl(tab, geminiOptions, effort, { click: true });
    await openGeminiMenu(tab);
    await readControl(tab, geminiLevels, levelMenu, { click: true });
    if (!(await readControl(tab, geminiOptions, effort)).selected) throw new Error('Gemini did not apply the thinking level.');
  }
  await tab.act({ action: 'press', target: { selector: geminiPicker }, value: 'Escape', timeoutMs: 4_000 });
  return { model: choice.text.match(/(?:\d+\s+)?(?:Hydrogen|Neon|Carbon)/i)?.[0] ?? choice.text, thinking: level.text.split('\n')[0] };
}

async function configureChatGPT(tab, depth) {
  const matcher = /^(?:思考|Thinking)$/i;
  let control = await readControl(tab, chatThinking, matcher, { allowMissing: true });
  if (!control) return { model: 'Browser default', thinking: 'Unavailable in this session' };
  if (depth !== 'current') {
    const enable = depth !== 'quick';
    if (control.selected !== enable) await readControl(tab, chatThinking, matcher, { click: true });
    control = await readControl(tab, chatThinking, matcher);
    if (control.selected !== enable) throw new Error('ChatGPT did not apply the Thinking toggle.');
  }
  return { model: 'Browser default', thinking: control.selected ? 'On' : 'Off' };
}

export function configureMode(tab, provider, depth) {
  if (provider.mode === 'gemini') return configureGemini(tab, depth);
  if (provider.mode === 'chatgpt') return configureChatGPT(tab, depth);
  return { model: 'Browser default', thinking: 'Unavailable in this session' };
}
