import type { ArticleForGenerateContent } from '../models/article';
import type { ContentGenerateProvider } from '../models/interfaces';
import type { RequiredHtmlTemplate } from '../models/template';

import { RunnablePassthrough } from '@langchain/core/runnables';
import { escape, escapeRegExp, pick } from 'es-toolkit';
import { JSDOM } from 'jsdom';
import juice from 'juice';
import safeMarkdown2Html from 'safe-markdown2html';

import type { PromptProvider } from '~/generate-newsletter/models/prompt-provider';
import { LoggingExecutor } from '~/logging/logging-executor';
import type { DateService } from '~/models/interfaces';
import type { Newsletter } from '~/models/newsletter';
import { ensureHrBeforeH2 } from '~/utils/string';

import GenerateNewsletter from '../llm-queries/generate-newsletter.llm';
import { NewsletterTitleValidationError } from '../utils/newsletter-title';
import { Chain, type ChainConfig } from './chain';

type CoreContent = Pick<Newsletter, 'title' | 'content'>;

function inlineCss(html: string): string {
  return juice(html);
}

type Config<TaskId> = ChainConfig<TaskId, ContentGenerateProvider> & {
  dateService: DateService;
  promptProvider?: PromptProvider['contentGenerate'];
};

export default class ContentGenerateChain<TaskId> extends Chain<
  TaskId,
  ContentGenerateProvider
> {
  private readonly dateService: DateService;
  private readonly minimumArticleCountForIssue: number;
  private readonly priorityArticleScoreThreshold: number;
  private readonly htmlTemplate: RequiredHtmlTemplate;
  private readonly promptProvider?: PromptProvider['contentGenerate'];

  constructor(config: Config<TaskId>) {
    super(config);

    this.dateService = config.dateService;
    this.promptProvider = config.promptProvider;
    this.minimumArticleCountForIssue =
      config.provider.publicationCriteria?.minimumArticleCountForIssue ?? 5;
    this.priorityArticleScoreThreshold =
      config.provider.publicationCriteria?.priorityArticleScoreThreshold ?? 8;
    this.htmlTemplate = {
      html: config.provider.htmlTemplate.html,
      markers: {
        title: config.provider.htmlTemplate.markers?.title ?? 'title',
        content: config.provider.htmlTemplate.markers?.content ?? 'content',
      },
    };
  }

  public get chain() {
    return RunnablePassthrough.assign({
      candidateArticles: () => this.fetchArticleCandidates(),
    })
      .pipe(
        RunnablePassthrough.assign({
          generatedCoreContent: ({ candidateArticles }) =>
            this.generateCoreContent(candidateArticles),
          candidateArticles: ({ candidateArticles }) => candidateArticles,
        }),
      )
      .pipe(
        RunnablePassthrough.assign({
          html: ({ generatedCoreContent }) =>
            this.renderHtml(generatedCoreContent),
          generatedCoreContent: ({ generatedCoreContent }) =>
            generatedCoreContent,
          candidateArticles: ({ candidateArticles }) => candidateArticles,
        }),
      )
      .pipe(
        RunnablePassthrough.assign({
          newsletterId: ({ html, generatedCoreContent, candidateArticles }) =>
            this.createNewsletter(
              html,
              generatedCoreContent,
              candidateArticles,
            ),
        }),
      )
      .withRetry({
        stopAfterAttempt: this.options.chain.stopAfterAttempt,
        onFailedAttempt: (error: unknown) => {
          // A full retry would regenerate the body and reset the title-only cap.
          if (error instanceof NewsletterTitleValidationError) throw error;
        },
      });
  }

  private async fetchArticleCandidates(): Promise<ArticleForGenerateContent[]> {
    return this.executeWithLogging(
      {
        event: 'generate.content.articles.fetch',
        level: 'debug',
        doneFields: (items) => ({ count: items.length }),
      },
      async () => {
        return await this.provider.fetchArticleCandidates();
      },
    );
  }

  private async generateCoreContent(
    candidateArticles: ArticleForGenerateContent[],
  ): Promise<CoreContent | null> {
    return this.executeWithLogging(
      {
        event: 'generate.content.core.generate',
        level: 'info',
        startFields: { count: candidateArticles.length },
        doneFields: (result) => ({ title: result?.title }),
      },
      async () => {
        if (candidateArticles.length === 0) {
          this.logger.debug({
            event: 'generate.content.core.generate.noarticle',
            taskId: this.taskId,
          });

          return null;
        }

        const hasHighImportancePost = candidateArticles.some(
          ({ importanceScore }) =>
            importanceScore >= this.priorityArticleScoreThreshold,
        );

        if (
          candidateArticles.length <= this.minimumArticleCountForIssue &&
          !hasHighImportancePost
        ) {
          this.logger.debug({
            event: 'generate.content.core.generate.criteria',
            taskId: this.taskId,
            data: {
              count: candidateArticles.length,
              hasHighImportancePost,
            },
          });

          return null;
        }

        const generateNewsletter = new GenerateNewsletter({
          model: this.provider.model,
          maxOutputTokens: this.provider.maxOutputTokens,
          temperature: this.provider.temperature,
          topP: this.provider.topP,
          topK: this.provider.topK,
          presencePenalty: this.provider.presencePenalty,
          frequencyPenalty: this.provider.frequencyPenalty,
          logger: this.logger,
          taskId: this.taskId,
          targetArticles: candidateArticles,
          options: pick(this.options, ['content', 'llm']),
          loggingExecutor: new LoggingExecutor(
            this.logger,
            this.taskId as TaskId,
          ),
          subscribePageUrl: this.provider.subscribePageUrl,
          newsletterBrandName: this.provider.newsletterBrandName,
          dateService: this.dateService,
          promptBuilder: this.promptProvider?.generateNewsletter,
          titlePromptBuilder: this.promptProvider?.rewriteTitle,
          recentTitles: await this.provider.fetchRecentTitles?.(
            this.dateService.getPublicationISODateString(),
          ),
        });

        const { result } = await generateNewsletter.execute();
        return result;
      },
    );
  }

  private async renderHtml(
    coreContent: CoreContent | null,
  ): Promise<string | null> {
    return this.executeWithLogging(
      {
        event: 'generate.content.html.render',
        level: 'debug',
        startFields: { coreContent },
        doneFields: (html) => ({ html }),
      },
      async () => {
        if (!coreContent) {
          return null;
        }

        const { html, markers } = this.htmlTemplate;
        const titlePlaceholder = `{{${markers.title}}}`;
        const contentPlaceholder = `{{${markers.content}}}`;
        // The title comes from LLM output over crawled pages, so it is
        // untrusted. HTML escaping makes it safe in element text and in
        // quoted plain-text attributes (e.g. alt, title) only; it does not
        // make it safe in URL attributes (href, src), event handlers, or
        // style/script contexts.
        const title = escape(coreContent.title);
        const content = safeMarkdown2Html(
          ensureHrBeforeH2(coreContent.content),
          {
            window: new JSDOM('').window,
            linkTargetBlank: true,
            fixMalformedUrls: true,
            fixBoldSyntax: true,
            convertStrikethrough: true,
          },
        );
        const placeholderPattern = new RegExp(
          [titlePlaceholder, contentPlaceholder].map(escapeRegExp).join('|'),
          'g',
        );

        // Single pass with a function replacer: inserted values are never
        // rescanned for placeholders, and `$&`-style sequences stay literal.
        // If both markers are the same, the title wins, as it did when the
        // title was replaced first.
        return html.replace(placeholderPattern, (placeholder) =>
          placeholder === titlePlaceholder ? title : content,
        );
      },
    );
  }

  private async createNewsletter(
    html: string | null,
    coreContent: CoreContent | null,
    candidateArticles: ArticleForGenerateContent[],
  ): Promise<string | number | null> {
    return this.executeWithLogging(
      {
        event: 'generate.content.newsletter.create',
        level: 'debug',
        startFields: { html, count: candidateArticles.length },
        doneFields: (id) => ({ id }),
      },
      async () => {
        if (!html || !coreContent) {
          return null;
        }

        const { id } = await this.provider.saveNewsletter({
          newsletter: {
            ...coreContent,
            htmlBody: inlineCss(html),
            issueOrder: this.provider.issueOrder,
            date: this.dateService.getPublicationISODateString(),
          },
          usedArticles: candidateArticles,
        });

        return id;
      },
    );
  }
}
