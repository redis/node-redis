import { CommandParser } from '@redis/client/dist/lib/client/parser';
import { RESP_TYPES } from '@redis/client/dist/lib/RESP/decoder';
import { BlobStringReply, Command, DoubleReply, RedisArgument, ReplyUnion, TypeMapping } from '@redis/client/dist/lib/RESP/types';
import { transformDoubleReply } from '@redis/client/dist/lib/commands/generic-transformers';
import { DEFAULT_DIALECT } from '../dialect/default';
import { getMapValue, mapLikeEntries, mapLikeValues } from './reply-transformers';

export interface Terms {
  mode: 'INCLUDE' | 'EXCLUDE';
  dictionary: RedisArgument;
}

export interface FtSpellCheckOptions {
  DISTANCE?: number;
  TERMS?: Terms | Array<Terms>;
  DIALECT?: number;
}

function parseSpellCheckScore(score: unknown, preserve?: unknown, typeMapping?: TypeMapping): DoubleReply {
  if (typeof score === 'number') {
    return score as unknown as DoubleReply;
  }

  return transformDoubleReply[2](score as BlobStringReply, preserve, typeMapping);
}

function isNumericScoreToken(value: unknown): boolean {
  if (typeof value === 'number') {
    return !Number.isNaN(value);
  }

  const text = value instanceof Buffer
    ? value.toString()
    : typeof value === 'string'
      ? value
      : '';

  return text.trim() !== '' && !Number.isNaN(Number(text));
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- matches TransformReply contract
function transformSpellCheckReplyResp3(rawReply: ReplyUnion, preserve?: any, typeMapping?: TypeMapping): SpellCheckReply {
  const transformed: SpellCheckReply = [];
  const results = getMapValue(rawReply, ['results', 'Results']) ?? rawReply;

  for (const [term, rawSuggestions] of mapLikeEntries(results)) {
    const suggestions: Array<{
      score: DoubleReply;
      suggestion: string;
    }> = [];

    for (const rawSuggestion of mapLikeValues(rawSuggestions)) {
      if (Array.isArray(rawSuggestion) && rawSuggestion.length >= 2) {
        const first = rawSuggestion[0];
        const second = rawSuggestion[1];

        const firstIsScore = typeof first === 'number' && typeof second !== 'number'
          ? true
          : typeof second === 'number' && typeof first !== 'number'
            ? false
            : typeMapping?.[RESP_TYPES.MAP] === Array
              ? false
              : isNumericScoreToken(first);

        if (firstIsScore) {
          suggestions.push({
            score: parseSpellCheckScore(first, preserve, typeMapping),
            suggestion: second.toString()
          });
        } else {
          suggestions.push({
            score: parseSpellCheckScore(second, preserve, typeMapping),
            suggestion: first.toString()
          });
        }

        continue;
      }

      const entries = mapLikeEntries(rawSuggestion);
      if (entries.length === 0) continue;

      const [suggestion, score] = entries[0];
      suggestions.push({
        score: parseSpellCheckScore(score, preserve, typeMapping),
        suggestion
      });
    }

    transformed.push({
      term,
      suggestions
    });
  }

  return transformed;
}

export default {
  // Keyless read: replica-safe, but the metadata-derived isReplicaSafe
  // returns false for keyless commands, so opt in explicitly (restores the
  // pre-derivation master behavior).
  IS_READ_ONLY: true,
  parseCommand(parser: CommandParser, index: RedisArgument, query: RedisArgument, options?: FtSpellCheckOptions) {
    parser.push('FT.SPELLCHECK', index, query);

    if (options?.DISTANCE) {
      parser.push('DISTANCE', options.DISTANCE.toString());
    }

    if (options?.TERMS) {
      if (Array.isArray(options.TERMS)) {
        for (const term of options.TERMS) {
          parseTerms(parser, term);
        }
      } else {
        parseTerms(parser, options.TERMS);
      }
    }

    if (options?.DIALECT) {
      parser.push('DIALECT', options.DIALECT.toString());
    } else {
      parser.push('DIALECT', DEFAULT_DIALECT);
    }
  },
  transformReply: {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- matches TransformReply contract
    2: (rawReply: SpellCheckRawReply, preserve?: any, typeMapping?: TypeMapping): SpellCheckReply => {
      return rawReply.map(([, term, suggestions]) => ({
        term,
        suggestions: suggestions.map(([score, suggestion]) => ({
          score: transformDoubleReply[2](score as unknown as BlobStringReply, preserve, typeMapping),
          suggestion
        }))
      }));
    },
    3: transformSpellCheckReplyResp3,
  },
} as const satisfies Command;

function parseTerms(parser: CommandParser, { mode, dictionary }: Terms) {
  parser.push('TERMS', mode, dictionary);
}

type SpellCheckRawReply = Array<[
  _: string,
  term: string,
  suggestions: Array<[score: string, suggestion: string]>
]>;

type SpellCheckReply = Array<{
  term: string,
  suggestions: Array<{
    score: DoubleReply,
    suggestion: string
  }>
}>;
