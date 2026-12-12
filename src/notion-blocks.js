import crypto from "node:crypto";
import { parseInlineMarkdown, standaloneEquation } from "./markdown.js";

const BLOCK_TYPE_MAP = {
  paragraph: "text",
  heading_1: "header",
  heading_2: "sub_header",
  heading_3: "sub_sub_header",
  bulleted_list_item: "bulleted_list",
  numbered_list_item: "numbered_list",
  to_do: "to_do",
  toggle: "toggle",
  quote: "quote",
  callout: "callout",
  code: "code",
  equation: "equation",
  divider: "divider",
};

function titleValue(text) {
  // Code blocks store text verbatim without inline parsing.
  return [[String(text ?? "")]];
}

function richTextValue(text) {
  const runs = parseInlineMarkdown(String(text ?? ""));
  if (!runs.length) {
    return [[""]];
  }
  return runs;
}

function validateRuns(runs) {
  if (!Array.isArray(runs) || runs.length === 0) {
    throw new Error("runs must be a nonempty array of Notion rich-text runs.");
  }
  for (const run of runs) {
    if (!Array.isArray(run) || run.length < 1 || run.length > 2 || typeof run[0] !== "string"
      || (run.length === 2 && !Array.isArray(run[1]))) {
      throw new Error("Each rich-text run must be [text] or [text, annotations].");
    }
    for (const annotation of run[1] ?? []) {
      if (!Array.isArray(annotation) || typeof annotation[0] !== "string") {
        throw new Error("Each rich-text annotation must be [tag, ...args].");
      }
      if (annotation[0] === "e" && (run[0] !== "⁍" || annotation.length !== 2
        || typeof annotation[1] !== "string" || !annotation[1].trim())) {
        throw new Error('An equation run must be ["⁍", [["e", "nonempty LaTeX expression"]]].');
      }
    }
  }
}

function normalizeBlock(block) {
  if (!block || typeof block !== "object") {
    throw new Error("Each block must be an object.");
  }

  const type = block.type;
  if (!Object.hasOwn(BLOCK_TYPE_MAP, type)) {
    throw new Error(`Unsupported block type: ${String(type)}`);
  }
  if (type === "equation") {
    if (typeof block.expression !== "string" || !block.expression.trim()) {
      throw new Error("An equation block requires a nonempty LaTeX expression.");
    }
    if (block.text !== undefined || block.runs !== undefined || block.children?.length) {
      throw new Error("An equation block accepts expression without text, runs, or children.");
    }
    return { type, expression: block.expression.trim() };
  }
  if (block.runs !== undefined) {
    if (["code", "divider"].includes(type)) {
      throw new Error(`runs is not supported on ${type} blocks.`);
    }
    if (block.text !== undefined) {
      throw new Error("Provide either text or runs on a block.");
    }
    validateRuns(block.runs);
  }

  if (type === "paragraph" && !block.children?.length) {
    const run = block.runs?.length === 1 ? block.runs[0] : undefined;
    const annotations = run?.[1];
    const expression = annotations?.length === 1 && annotations[0][0] === "e"
      ? annotations[0][1]
      : standaloneEquation(block.text);
    if (expression) {
      return { type: "equation", expression };
    }
  }

  return {
    type,
    text: block.text ?? "",
    runs: block.runs,
    checked: Boolean(block.checked),
    language: block.language ?? "plain text",
    icon: block.icon ?? "💡",
    children: Array.isArray(block.children) ? block.children : [],
  };
}

function blockProperties(block) {
  switch (block.type) {
    case "divider":
      return undefined;
    case "to_do":
      return {
        title: block.runs ?? richTextValue(block.text),
        checked: [[block.checked ? "Yes" : "No"]],
      };
    case "code":
      // Code blocks keep raw text — inline markdown shouldn't be parsed inside code.
      return {
        title: titleValue(block.text),
        language: titleValue(block.language),
      };
    case "equation":
      return { title: titleValue(block.expression) };
    default:
      return {
        title: block.runs ?? richTextValue(block.text),
      };
  }
}

function blockFormat(block) {
  if (block.type === "callout") {
    return {
      page_icon: block.icon,
    };
  }

  return undefined;
}

function createBlockPayload({ block, id, parentId, spaceId, now, childIds }) {
  const payload = {
    id,
    version: 1,
    type: BLOCK_TYPE_MAP[block.type],
    parent_id: parentId,
    parent_table: "block",
    alive: true,
    created_time: now,
    last_edited_time: now,
    space_id: spaceId,
  };

  const properties = blockProperties(block);
  if (properties) {
    payload.properties = properties;
  }

  const format = blockFormat(block);
  if (format) {
    payload.format = format;
  }

  if (childIds.length) {
    payload.content = childIds;
  }

  return payload;
}

function walkBlocks(inputBlocks, parentId, spaceId, tree, rootIds, depth = 0) {
  if (depth > 50) {
    throw new Error("Block nesting is too deep.");
  }

  for (const rawBlock of inputBlocks) {
    const block = normalizeBlock(rawBlock);
    const id = crypto.randomUUID();
    const childIds = [];

    if (block.children?.length) {
      walkBlocks(block.children, id, spaceId, tree, childIds, depth + 1);
    }

    const payload = createBlockPayload({
      block,
      id,
      parentId,
      spaceId,
      now: Date.now(),
      childIds,
    });

    tree.setOps.push({
      id,
      table: "block",
      path: [],
      command: "set",
      args: payload,
    });

    rootIds.push(id);
  }
}

export function buildBlockTree(blocks, pageId, spaceId) {
  const inputBlocks = Array.isArray(blocks) ? blocks : [];
  const tree = { rootIds: [], setOps: [] };
  walkBlocks(inputBlocks, pageId, spaceId, tree, tree.rootIds);
  return tree;
}
