// npx esbuild src/lib/localfiles.check.ts --bundle --platform=node | node
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { rawHtml } from './mdhtml';
import { rehypeLocalFiles, rehypeProsePaths, decodeMarkdownPath } from './prosepath';

const links: string[] = [];
const html = renderToStaticMarkup(createElement(Markdown, {
  remarkPlugins: [remarkGfm], rehypePlugins: [rehypeLocalFiles, ...rawHtml, rehypeProsePaths(() => true)],
  components: { a: ({href, children}) => {
    if (href) links.push(decodeMarkdownPath(href));
    return createElement('span', null, children);
  } },
}, `|安装包|所在目录|
|---|---|
|[ChatCode.app](file:///tmp/macOS/ChatCode.app)|[打开目录](file:///tmp/macOS/)|
|[TT Center.apk](file:///tmp/测试%20包/test.apk)|[打开目录](file://localhost/tmp/测试%20包/)|

[坏](file://remote/share/) [坏](file:////remote/share/) [坏](file:///%2Fremote/) [坏](file:///tmp/%00/) [坏](javascript:alert) ![图](file:///tmp/x.png) [网页](https://example.org/)`));
const expected = ['/tmp/macOS/ChatCode.app', '/tmp/macOS/', '/tmp/测试 包/test.apk', '/tmp/测试 包/', 'https://example.org/'];
if (JSON.stringify(links) !== JSON.stringify(expected) || html.includes('file:') || !html.includes('<table>') || html.split('打开目录').length !== 3) throw Error(JSON.stringify({ links, html }));
console.log('Markdown table file URLs, labels, decoding and blocked protocols OK');
