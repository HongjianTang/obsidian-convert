import * as fs from 'fs';
import * as path from 'path';
import {
  Config,
  ConfigLoader,
  SourceFolderConfig,
  WikiLinkConfig,
  BrokenWikiLinkHandling,
  BrokenWikiLinkTargetStrategy,
} from './Config';
import {
  BuiltInTransformerName,
  TransformerConfig,
  isValidPattern,
} from '../../domain/transformer';
import { ErrorReporter, SourceLocation } from '../../domain/error';

const yaml: any = require('yaml');

/**
 * Error thrown when configuration is invalid
 */
export class ConfigError extends Error {
  constructor(
    message: string,
    public readonly configPath?: string,
    public readonly field?: string,
    public readonly location?: SourceLocation
  ) {
    super(message);
    this.name = 'ConfigError';
  }
}

/**
 * Default configuration values
 */
const DEFAULT_ATTACHMENT_DIR = 'public/attachments';
const DEFAULT_WIKILINK_ADD_MD_EXTENSION = true;

const BROKEN_WIKILINK_HANDLING_VALUES: ReadonlyArray<BrokenWikiLinkHandling> = [
  'keep',
  'remove',
  'placeholder',
  'text',
  'brokenLinkTarget',
];

const BROKEN_WIKILINK_TARGET_STRATEGY_VALUES: ReadonlyArray<BrokenWikiLinkTargetStrategy> = [
  'url',
  'page',
  'grayed',
];

const BUILT_IN_TRANSFORMER_NAMES: ReadonlyArray<BuiltInTransformerName> = [
  'wikilink',
  'callout',
  'frontmatter',
  'attachment',
];

/**
 * YAML-based configuration loader
 */
export class YamlConfigLoader implements ConfigLoader {
  async load(configPath: string): Promise<Config> {
    const absolutePath = path.resolve(configPath);

    if (!fs.existsSync(absolutePath)) {
      throw new ConfigError(
        `Configuration file not found: ${absolutePath}`,
        absolutePath
      );
    }

    const content = await fs.promises.readFile(absolutePath, 'utf-8');

    let rawConfig: Record<string, unknown>;
    try {
      rawConfig = yaml.parse(content) as Record<string, unknown>;
    } catch (error: unknown) {
      if (error instanceof Error && (error as any).name === 'YAMLParseError') {
        const location = this.extractYamlLocation(error);
        const reporter = new ErrorReporter();
        reporter.addYamlError(error, absolutePath, content);
        const formattedError = reporter.formatError(reporter.getErrors()[0], { showContext: true });
        throw new ConfigError(
          `YAML parse error: ${error.message}\n${formattedError}`,
          absolutePath,
          undefined,
          location
        );
      }
      throw error instanceof Error ? error : new Error(String(error));
    }

    return this.validateAndBuild(rawConfig, absolutePath, content);
  }

  /**
   * Extract location from YAML parse error
   */
  private extractYamlLocation(error: unknown): SourceLocation {
    const linePos = (error as any)?.linePos as Array<{ line: number; col: number }> | undefined;
    if (linePos && linePos[0]) {
      return {
        line: linePos[0].line,
        column: linePos[0].col,
      };
    }
    // Try to extract from error message
    const message = (error as any)?.message;
    const match = typeof message === 'string' ? message.match(/at line (\d+), column (\d+)/i) : null;
    if (match) {
      return {
        line: parseInt(match[1], 10),
        column: parseInt(match[2], 10),
      };
    }
    return { line: 1, column: 1 };
  }

  async exists(configPath: string): Promise<boolean> {
    const absolutePath = path.resolve(configPath);
    return fs.existsSync(absolutePath);
  }

  private parseTransformerConfig(
    raw: Record<string, unknown>,
    configPath: string
  ): TransformerConfig {
    const transformerConfig: TransformerConfig = {};

    // Parse custom transformers
    if (raw.custom !== undefined) {
      if (!Array.isArray(raw.custom)) {
        throw new ConfigError(
          'transformer.custom must be an array',
          configPath,
          'transformer.custom'
        );
      }

      transformerConfig.custom = raw.custom.map((item: unknown, index: number) => {
        if (typeof item !== 'object' || item === null) {
          throw new ConfigError(
            `transformer.custom[${index}] must be an object`,
            configPath,
            `transformer.custom[${index}]`
          );
        }

        const t = item as Record<string, unknown>;

        if (!t.name || typeof t.name !== 'string') {
          throw new ConfigError(
            `transformer.custom[${index}].name is required and must be a string`,
            configPath,
            `transformer.custom[${index}].name`
          );
        }

        if (!t.pattern || typeof t.pattern !== 'string') {
          throw new ConfigError(
            `transformer.custom[${index}].pattern is required and must be a string`,
            configPath,
            `transformer.custom[${index}].pattern`
          );
        }

        if (!isValidPattern(t.pattern as string)) {
          throw new ConfigError(
            `transformer.custom[${index}].pattern is not a valid regex`,
            configPath,
            `transformer.custom[${index}].pattern`
          );
        }

        if (!t.transform || typeof t.transform !== 'string') {
          throw new ConfigError(
            `transformer.custom[${index}].transform is required and must be a string`,
            configPath,
            `transformer.custom[${index}].transform`
          );
        }

        return {
          name: t.name as string,
          pattern: t.pattern as string,
          transform: t.transform as string,
          priority: t.priority as number | undefined,
          enabled: t.enabled as boolean | undefined,
          description: t.description as string | undefined,
        };
      });
    }

    // Parse built-in transformer configuration
    if (raw.builtIn !== undefined) {
      if (typeof raw.builtIn !== 'object' || raw.builtIn === null) {
        throw new ConfigError(
          'transformer.builtIn must be an object',
          configPath,
          'transformer.builtIn'
        );
      }

      transformerConfig.builtIn = {};
      const builtInRaw = raw.builtIn as Record<string, unknown>;
      for (const [key, value] of Object.entries(builtInRaw)) {
        if (!BUILT_IN_TRANSFORMER_NAMES.includes(key as BuiltInTransformerName)) {
          throw new ConfigError(
            `transformer.builtIn.${key} is not a supported built-in transformer`,
            configPath,
            `transformer.builtIn.${key}`
          );
        }

        if (typeof value !== 'object' || value === null) {
          throw new ConfigError(
            `transformer.builtIn.${key} must be an object`,
            configPath,
            `transformer.builtIn.${key}`
          );
        }
        const builtInItem = value as Record<string, unknown>;
        transformerConfig.builtIn[key as BuiltInTransformerName] = {
          enabled: builtInItem.enabled !== false,
          options: builtInItem.options as Record<string, unknown> | undefined,
        };
      }
    }

    // Parse default priority
    if (raw.defaultPriority !== undefined) {
      if (typeof raw.defaultPriority !== 'number') {
        throw new ConfigError(
          'transformer.defaultPriority must be a number',
          configPath,
          'transformer.defaultPriority'
        );
      }
      transformerConfig.defaultPriority = raw.defaultPriority;
    }

    // Parse error isolation
    if (raw.errorIsolation !== undefined) {
      if (typeof raw.errorIsolation !== 'boolean') {
        throw new ConfigError(
          'transformer.errorIsolation must be a boolean',
          configPath,
          'transformer.errorIsolation'
        );
      }
      transformerConfig.errorIsolation = raw.errorIsolation;
    }

    return transformerConfig;
  }

  private validateAndBuild(
    raw: Record<string, unknown>,
    configPath: string,
    content?: string
  ): Config {
    // Validate sourceFolders
    if (!raw.sourceFolders) {
      const location = content ? { line: this.findFieldLine(content, 'sourceFolders'), column: 1 } : { line: 1, column: 1 };
      throw new ConfigError(
        'Missing required field: sourceFolders',
        configPath,
        'sourceFolders',
        location
      );
    }

    if (!Array.isArray(raw.sourceFolders)) {
      const location = content ? { line: this.findFieldLine(content, 'sourceFolders'), column: 1 } : { line: 1, column: 1 };
      throw new ConfigError(
        'sourceFolders must be an array',
        configPath,
        'sourceFolders',
        location
      );
    }

    if (raw.sourceFolders.length === 0) {
      throw new ConfigError(
        'sourceFolders cannot be empty',
        configPath,
        'sourceFolders',
        { line: this.findFieldLine(content || '', 'sourceFolders'), column: 1 }
      );
    }

    const sourceFolders: SourceFolderConfig[] = raw.sourceFolders.map(
      (folder: Record<string, unknown>, index: number) => {
        if (!folder.path || typeof folder.path !== 'string') {
          throw new ConfigError(
            `sourceFolders[${index}].path is required and must be a string`,
            configPath,
            `sourceFolders[${index}].path`,
            { line: this.findArrayFieldLine(content || '', 'sourceFolders', index), column: 1 }
          );
        }

        return {
          path: folder.path,
          include: folder.include as string | undefined,
          exclude: folder.exclude as string | undefined,
        };
      }
    );

    // Validate outputDir
    if (!raw.outputDir || typeof raw.outputDir !== 'string') {
      throw new ConfigError(
        'Missing required field: outputDir',
        configPath,
        'outputDir',
        { line: this.findFieldLine(content || '', 'outputDir'), column: 1 }
      );
    }

    const config: Config = {
      sourceFolders,
      outputDir: raw.outputDir,
      attachmentDir: (raw.attachmentDir as string) || DEFAULT_ATTACHMENT_DIR,
    };

    if (raw.autoTitle !== undefined) {
      if (typeof raw.autoTitle !== 'boolean') {
        throw new ConfigError(
          'autoTitle must be a boolean',
          configPath,
          'autoTitle',
          { line: this.findFieldLine(content || '', 'autoTitle'), column: 1 }
        );
      }
      config.autoTitle = raw.autoTitle;
    }

    // Validate and load transformer configuration
    if (raw.transformer !== undefined) {
      config.transformer = this.parseTransformerConfig(
        raw.transformer as Record<string, unknown>,
        configPath
      );
    }

    // Validate and load wikiLink configuration
    if (raw.wikiLink !== undefined) {
      if (typeof raw.wikiLink !== 'object' || raw.wikiLink === null) {
        throw new ConfigError(
          'wikiLink must be an object',
          configPath,
          'wikiLink',
          { line: this.findFieldLine(content || '', 'wikiLink'), column: 1 }
        );
      }

      const wl = raw.wikiLink as Record<string, unknown>;
      const wikiLinkConfig: WikiLinkConfig = {};

      if (wl.brokenLinkHandling !== undefined) {
        if (typeof wl.brokenLinkHandling !== 'string') {
          throw new ConfigError(
            'wikiLink.brokenLinkHandling must be a string',
            configPath,
            'wikiLink.brokenLinkHandling',
            { line: this.findFieldLine(content || '', 'brokenLinkHandling'), column: 1 }
          );
        }
        const v = wl.brokenLinkHandling as BrokenWikiLinkHandling;
        if (!BROKEN_WIKILINK_HANDLING_VALUES.includes(v)) {
          throw new ConfigError(
            `wikiLink.brokenLinkHandling must be one of: ${BROKEN_WIKILINK_HANDLING_VALUES.join(', ')}`,
            configPath,
            'wikiLink.brokenLinkHandling',
            { line: this.findFieldLine(content || '', 'brokenLinkHandling'), column: 1 }
          );
        }
        wikiLinkConfig.brokenLinkHandling = v;
      }

      if (wl.brokenLinkPlaceholder !== undefined) {
        if (typeof wl.brokenLinkPlaceholder !== 'string') {
          throw new ConfigError(
            'wikiLink.brokenLinkPlaceholder must be a string',
            configPath,
            'wikiLink.brokenLinkPlaceholder',
            { line: this.findFieldLine(content || '', 'brokenLinkPlaceholder'), column: 1 }
          );
        }
        wikiLinkConfig.brokenLinkPlaceholder = wl.brokenLinkPlaceholder as string;
      }

      if (wl.addMdExtension !== undefined) {
        if (typeof wl.addMdExtension !== 'boolean') {
          throw new ConfigError(
            'wikiLink.addMdExtension must be a boolean',
            configPath,
            'wikiLink.addMdExtension',
            { line: this.findFieldLine(content || '', 'addMdExtension'), column: 1 }
          );
        }
        wikiLinkConfig.addMdExtension = wl.addMdExtension as boolean;
      } else {
        wikiLinkConfig.addMdExtension = DEFAULT_WIKILINK_ADD_MD_EXTENSION;
      }

      if (wikiLinkConfig.brokenLinkHandling === 'brokenLinkTarget') {
        if (wl.brokenLinkTarget === undefined || typeof wl.brokenLinkTarget !== 'object' || wl.brokenLinkTarget === null) {
          throw new ConfigError(
            'wikiLink.brokenLinkTarget is required when wikiLink.brokenLinkHandling is "brokenLinkTarget"',
            configPath,
            'wikiLink.brokenLinkTarget',
            { line: this.findFieldLine(content || '', 'brokenLinkTarget'), column: 1 }
          );
        }

        const blt = wl.brokenLinkTarget as Record<string, unknown>;
        const strategy = blt.strategy;
        const target = blt.target;

        if (typeof strategy !== 'string') {
          throw new ConfigError(
            'wikiLink.brokenLinkTarget.strategy must be a string',
            configPath,
            'wikiLink.brokenLinkTarget.strategy',
            { line: this.findFieldLine(content || '', 'strategy'), column: 1 }
          );
        }
        if (!BROKEN_WIKILINK_TARGET_STRATEGY_VALUES.includes(strategy as BrokenWikiLinkTargetStrategy)) {
          throw new ConfigError(
            `wikiLink.brokenLinkTarget.strategy must be one of: ${BROKEN_WIKILINK_TARGET_STRATEGY_VALUES.join(', ')}`,
            configPath,
            'wikiLink.brokenLinkTarget.strategy',
            { line: this.findFieldLine(content || '', 'strategy'), column: 1 }
          );
        }
        if (typeof target !== 'string' || target.length === 0) {
          throw new ConfigError(
            'wikiLink.brokenLinkTarget.target is required and must be a non-empty string',
            configPath,
            'wikiLink.brokenLinkTarget.target',
            { line: this.findFieldLine(content || '', 'target'), column: 1 }
          );
        }

        wikiLinkConfig.brokenLinkTarget = {
          strategy: strategy as BrokenWikiLinkTargetStrategy,
          target: target as string,
        };
      }

      config.wikiLink = wikiLinkConfig;
    }

    return config;
  }

  /**
   * Find the line number where a field appears in YAML content
   */
  private findFieldLine(content: string, fieldName: string): number {
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      // Match field at start of line (with optional leading whitespace)
      if (line.match(new RegExp(`^\\s*${fieldName}\\s*:`))) {
        return i + 1; // 1-based line number
      }
    }
    return 1;
  }

  /**
   * Find the line number for an array element in YAML content
   */
  private findArrayFieldLine(content: string, fieldName: string, index: number): number {
    const lines = content.split(/\r?\n/);
    let currentIndex = 0;
    let inTargetArray = false;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];

      // Check if we entered the target array
      if (line.match(new RegExp(`^\\s*${fieldName}\\s*:`))) {
        inTargetArray = true;
        continue;
      }

      if (inTargetArray) {
        // Track array indentation
        if (line.match(/^\s*-\s*/)) {
          if (currentIndex === index) {
            return i + 1;
          }
          currentIndex++;
        } else if (line.match(/^\s*\S/) && !line.match(/^\s*#/)) {
          // Exited the array (non-comment, non-blank line at same or less indentation)
          break;
        }
      }
    }

    return 1;
  }
}