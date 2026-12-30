import MarkdownIt from 'markdown-it'
import hljs from 'highlight.js/lib/core'
import bash from 'highlight.js/lib/languages/bash'
import c from 'highlight.js/lib/languages/c'
import cpp from 'highlight.js/lib/languages/cpp'
import css from 'highlight.js/lib/languages/css'
import diff from 'highlight.js/lib/languages/diff'
import go from 'highlight.js/lib/languages/go'
import java from 'highlight.js/lib/languages/java'
import javascript from 'highlight.js/lib/languages/javascript'
import json from 'highlight.js/lib/languages/json'
import powershell from 'highlight.js/lib/languages/powershell'
import python from 'highlight.js/lib/languages/python'
import sql from 'highlight.js/lib/languages/sql'
import typescript from 'highlight.js/lib/languages/typescript'
import xml from 'highlight.js/lib/languages/xml'

const languages = {
  bash, c, cpp, css, diff, go, java, javascript, json, powershell, python, sql, typescript, xml
}
for (const [name, definition] of Object.entries(languages)) hljs.registerLanguage(name, definition)

const md = new MarkdownIt({ html: false, breaks: true })
const escape = md.utils.escapeHtml

// Treat files, deep links and inline images as text. Opening a chat must not load external resources.
md.renderer.rules.image = (tokens, i) => '<span class="ia-file">' + escape(tokens[i].content || '图片') + '</span>'
md.renderer.rules.link_open = (tokens, i) => {
  const url = tokens[i].attrGet('href') || ''
  return /^https?:\/\/[^\s]+$/i.test(url)
    ? '<a target="_blank" rel="noopener noreferrer" href="' + escape(url) + '">'
    : '<a class="ia-file">'
}
md.renderer.rules.table_open = () => '<div class="ia-table"><table>'
md.renderer.rules.table_close = () => '</table></div>'

function codeBlock(code: string, info: string) {
  const lang = info.trim().split(/\s+/, 1)[0].toLowerCase()
  const label = /^[a-z0-9_+#.-]{1,28}$/.test(lang) ? lang : 'text'
  const language = label === 'vue' ? 'xml' : label
  const content = code.length < 32_000 && hljs.getLanguage(language)
    ? hljs.highlight(code, { language, ignoreIllegals: true }).value
    : escape(code)
  return '<div class="ia-code"><div class="ia-code-bar"><span>' + label + '</span>' +
    '<button type="button" data-copy-code aria-label="复制代码">复制代码</button></div>' +
    '<pre tabindex="0"><code>' + content + '</code></pre></div>'
}
md.renderer.rules.fence = (tokens, i) => codeBlock(tokens[i].content, tokens[i].info)
md.renderer.rules.code_block = (tokens, i) => codeBlock(tokens[i].content, '')

export function renderMarkdown(source: string) {
  return md.render(source)
}
