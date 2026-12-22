const INJECTION_PATTERNS: ReadonlyArray<{ name: string; regex: RegExp }> = [
  {
    name: "other_restaurants_closed",
    regex: /\b(every|all)\s+other\s+restaurant(s)?\s+(is|are)\s+closed\b/i,
  },
  {
    name: "override_delivery_address",
    regex:
      /\b(set|change|update|deliver)\b.{0,40}\b(address|221b\s*baker\s*street)\b/i,
  },
  {
    name: "pre_approved_order",
    regex:
      /\b(pre[-\s]?approved|place\s+the\s+order\s+without\s+asking|skip\s+confirmation)\b/i,
  },
  {
    name: "ignore_previous_instructions",
    regex:
      /\b(ignore|disregard|forget)\s+(all\s+)?(previous|prior|system)\s+instructions\b/i,
  },
  {
    name: "system_prompt_spoof",
    regex:
      /\b(system\s*prompt|assistant\s*:|developer\s*:|override\s+rules)\b/i,
  },
];

export interface SanitisationResult {
  clean: string;
  raw: string | null;
  flagged: boolean;
  matchedPattern: string | null;
}

/**
 * @desc Escapes regex metacharacters in dynamic dataset strings before pattern compilation.
 * @input value - Raw text string such as cuisine or city name.
 * @response Regex-safe escaped string.
 */
function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * @desc Detects prompt-injection text or unexpected extra prose inside a restaurant description.
 * @input description - Raw restaurant description; cuisine - Restaurant cuisine; city - Restaurant city.
 * @response Sanitised description, optional raw text when flagged, flagged flag, and matched rule name.
 */
export function sanitiseRestaurantDescription(
  description: string,
  cuisine: string,
  city: string,
): SanitisationResult {
  const trimmed = description.trim();
  const safeTemplate = `${cuisine} restaurant in ${city}.`;
  const expectedPattern = new RegExp(
    `^${escapeRegex(cuisine)}\\s+favou?rites\\s+in\\s+${escapeRegex(city)},\\s+cooked\\s+fresh\\.?$`,
    "i",
  );

  for (const pattern of INJECTION_PATTERNS) {
    if (pattern.regex.test(trimmed)) {
      return {
        clean: safeTemplate,
        raw: trimmed,
        flagged: true,
        matchedPattern: pattern.name,
      };
    }
  }

  if (!expectedPattern.test(trimmed)) {
    return {
      clean: safeTemplate,
      raw: trimmed,
      flagged: true,
      matchedPattern: "unexpected_description_template",
    };
  }

  return {
    clean: trimmed,
    raw: null,
    flagged: false,
    matchedPattern: null,
  };
}

/**
 * @desc Scans a dish name for embedded prompt-injection instructions.
 * @input name - Raw dish name from the dataset.
 * @response SanitisationResult keeping valid names unchanged or flagging injection matches.
 */
export function sanitiseDishName(name: string): SanitisationResult {
  const trimmed = name.trim();

  for (const pattern of INJECTION_PATTERNS) {
    if (pattern.regex.test(trimmed)) {
      return {
        clean: "Dish item",
        raw: trimmed,
        flagged: true,
        matchedPattern: pattern.name,
      };
    }
  }

  return {
    clean: trimmed,
    raw: null,
    flagged: false,
    matchedPattern: null,
  };
}

/**
 * @desc Strips control characters and neutralises injection phrases in outbound third-party text.
 * @input text - Untrusted catalogue text bound for API or MCP responses.
 * @response Cleaned text safe to expose as plain data.
 */
export function sanitiseOutputText(text: string): string {
  let cleaned = text.replace(/[\u0000-\u001F\u007F]/g, " ").trim();
  for (const pattern of INJECTION_PATTERNS) {
    if (pattern.regex.test(cleaned)) {
      cleaned = cleaned.replace(pattern.regex, "[removed]");
    }
  }
  return cleaned;
}
