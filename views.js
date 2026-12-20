// views フォルダのHTMLに値を差し込む小さなテンプレート処理
//   {{x}} 値(安全な形に変換) / {{{x}}} HTMLをそのまま / {{> file}} 別ファイルを挿入
//   {{#x}}…{{/x}} xがあるとき(配列なら繰り返し) / {{^x}}…{{/x}} xがないとき
import { readFileSync } from 'node:fs';

export const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const TAG = /\{\{([#^])(\w+)\}\}([\s\S]*?)\{\{\/\2\}\}|\{\{\{(\w+)\}\}\}|\{\{> (\w+)\}\}|\{\{(\w+)\}\}/g;

function value(data, key) {
  if (!(key in data)) throw new Error(`HTML内の {{${key}}} に対応する値がありません`);
  return data[key] ?? '';
}

// 差し込んだ値は再解釈しないので、投稿に {{ }} が書かれても文字のまま表示される
function fill(html, data) {
  return html.replace(TAG, (_, kind, section, inner, raw, partial, name) => {
    if (partial) return render(partial, data);
    if (raw) return value(data, raw);
    if (name) return esc(value(data, name));
    const v = value(data, section);
    const on = Array.isArray(v) ? v.length > 0 : Boolean(v);
    if (kind === '^') return on ? '' : fill(inner, data);
    if (Array.isArray(v)) return v.map((item) => fill(inner, { ...data, ...item })).join('');
    return on ? fill(inner, data) : '';
  });
}

// 毎回読み込むので、HTMLを保存してブラウザを更新すれば反映される
export function render(file, data) {
  return fill(readFileSync(new URL(`./views/${file}.html`, import.meta.url), 'utf8'), data);
}
