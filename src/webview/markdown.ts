import MarkdownIt from 'markdown-it';

// Text comes from a model that has read untrusted code: no raw HTML, no images, and links go through the host.
const md = new MarkdownIt({ html: false, linkify: true, breaks: false }).disable('image');

const LOCATION = /^((?:[\w@.+-]+\/)*[\w@.+-]+\.\w+):(\d+)(?:-\d+)?$/;
const esc = md.utils.escapeHtml;

md.renderer.rules.code_inline = (tokens, i) => {
  const text = tokens[i].content;
  const m = LOCATION.exec(text);
  return m ? `<a href="#" data-path="${esc(m[1])}" data-line="${m[2]}" class="loc">${esc(text)}</a>` : `<code>${esc(text)}</code>`;
};
md.renderer.rules.link_open = (tokens, i) => {
  const href = String(tokens[i].attrGet('href') ?? '');
  const file = /^(?!https?:)([^#]+?)(?:#L|:)(\d+)/.exec(href);
  return file ? `<a href="#" data-path="${esc(decodeURIComponent(file[1]))}" data-line="${file[2]}" class="loc">` : `<a href="#" data-url="${esc(href)}">`;
};

export const render = (text: string) => md.render(text);
