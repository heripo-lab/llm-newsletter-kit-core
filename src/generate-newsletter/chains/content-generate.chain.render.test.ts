import { LoggingExecutor } from '~/logging/logging-executor';

import GenerateNewsletter from '../llm-queries/generate-newsletter.llm';
import ContentGenerateChain from './content-generate.chain';

/**
 * Renders through the real safe-markdown2html, JSDOM and juice (and so the
 * css-what that juice's selector engine uses), unlike
 * content-generate.chain.test.ts, which mocks the Markdown renderer.
 */
vi.unmock('~/generate-newsletter/chains/content-generate.chain');

vi.mock('../llm-queries/generate-newsletter.llm', () => {
  let nextResult: any = null;
  class GenerateNewsletterMock {
    async execute() {
      return { result: nextResult, usage: {} };
    }
    static __setExecuteResult(r: any) {
      nextResult = r;
    }
  }
  return { default: GenerateNewsletterMock };
});

const TEMPLATE = `<html><head><style>
h1 { color: #111111; }
a[href^="https"] { color: #0000ff; }
ul > li { margin: 0; }
p:not(.note) { line-height: 1.5; }
p:before { content: "x"; }
</style></head><body><h1>{{title}}</h1>{{content}}</body></html>`;

const renderHtmlBody = async (markdown: string, title = 'Weekly Brief') => {
  const logger = { debug: vi.fn(), info: vi.fn(), error: vi.fn() } as any;
  const saveNewsletter = vi.fn().mockResolvedValue({ id: 1 });
  const chain = new ContentGenerateChain<{ id: string }>({
    logger,
    taskId: { id: 'task-1' },
    provider: {
      model: { name: 'model-x' },
      htmlTemplate: { html: TEMPLATE },
      issueOrder: 1,
      subscribePageUrl: 'https://sub.example',
      fetchArticleCandidates: vi
        .fn()
        .mockResolvedValue([
          { url: 'u', title: 't', summary: 's', importanceScore: 9 },
        ]),
      saveNewsletter,
    } as any,
    options: { chain: { stopAfterAttempt: 1 } } as any,
    loggingExecutor: new LoggingExecutor(logger, { id: 'task-1' }) as any,
    dateService: {
      getPublicationISODateString: vi.fn().mockReturnValue('2024-01-01'),
    } as any,
  });

  // Bind private methods so that the runnable mock preserves `this`
  for (const name of [
    'fetchArticleCandidates',
    'generateCoreContent',
    'renderHtml',
    'createNewsletter',
  ]) {
    (chain as any)[name] = (chain as any)[name].bind(chain);
  }

  (GenerateNewsletter as any).__setExecuteResult({
    title,
    content: markdown,
  });
  await (chain.chain as any).invoke({});

  expect(saveNewsletter).toHaveBeenCalledTimes(1);
  // juice runs on the saved htmlBody, after the template is filled in
  return saveNewsletter.mock.calls[0]![0].newsletter.htmlBody as string;
};

describe('ContentGenerateChain HTML rendering (real renderer)', () => {
  test('removes styles and form controls from generated Markdown', async () => {
    const html = await renderHtmlBody(
      [
        'Intro',
        '',
        '<style>body { display: none; }</style>',
        '',
        '<p style="position:fixed;background:url(https://evil.example/t.png)">Overlay</p>',
        '',
        '<form action="https://evil.example"><input name="pw" type="password"></form>',
      ].join('\n'),
    );

    expect(html).not.toContain('display: none');
    expect(html).not.toContain('evil.example');
    expect(html).not.toMatch(/<(form|input)\b/);
    expect(html).toContain('Overlay');
  });

  test('inlines template CSS, including attribute, child and :not() selectors', async () => {
    const html = await renderHtmlBody(
      '- [Link](https://a.example)\n- Item two',
    );

    expect(html).toContain('<h1 style="color: #111111;">Weekly Brief</h1>');
    expect(html).toMatch(/<li style="margin: 0;">/);
    expect(html).toContain(
      '<a href="https://a.example" target="_blank" rel="noopener noreferrer" style="color: #0000ff;">Link</a>',
    );
    expect(html).not.toContain('<style');
  });

  test('keeps bold markers literal inside code and link URLs', async () => {
    const html = await renderHtmlBody(
      'Use `f(**kwargs**)` and [docs](https://a.example/**x**) for **details**.',
    );

    expect(html).toContain('<code>f(**kwargs**)</code>');
    expect(html).toContain('href="https://a.example/**x**"');
    expect(html).toContain('<strong>details</strong>');
  });

  test('escapes markup in the generated title', async () => {
    const html = await renderHtmlBody(
      'Body',
      '<style>h1 { display: none; }</style><img src=x onerror=alert(1)>',
    );

    expect(html).not.toMatch(/<(style|img)\b/);
    expect(html).toContain(
      '<h1 style="color: #111111;">&lt;style&gt;h1 { display: none; }&lt;/style&gt;&lt;img src=x onerror=alert(1)&gt;</h1>',
    );
  });
});
