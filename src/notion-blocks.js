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
  table: "table",
  image: "image",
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
    if (["code", "divider", "table", "image"].includes(type)) {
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

  if (type === "table") {
    const { rows, column_widths: columnWidths } = block;
    const width = Array.isArray(rows?.[0]) ? rows[0].length : 0;
    if (!Array.isArray(rows) || width === 0 || !rows.every((row) =>
      Array.isArray(row) && row.length === width
      && row.every((cell) => cell === null || ["string", "number", "boolean"].includes(typeof cell)))) {
      throw new Error("A table needs a nonempty rectangular rows array of text, numbers, booleans, or null.");
    }
    if (columnWidths !== undefined && (!Array.isArray(columnWidths)
      || columnWidths.length !== width
      || !columnWidths.every((value) => Number.isSafeInteger(value) && value > 0))) {
      throw new Error("Table column_widths must contain one positive integer per column.");
    }
    if (block.children?.length) {
      throw new Error("Specify a table's cells in rows.");
    }
    return {
      type,
      rows,
      columnWidths,
      columnHeader: block.column_header === true,
      rowHeader: block.row_header === true,
    };
  }

  if (type === "image") {
    if (typeof block.file_path !== "string" || !block.file_path.trim()) {
      throw new Error("An image needs a nonempty file_path on the MCP server.");
    }
    if (block.children?.length) {
      throw new Error("An image cannot contain child blocks.");
    }
    return { type, filePath: block.file_path, caption: block.caption };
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
    case "table":
      return undefined;
    case "image":
      return { caption: parseInlineMarkdown(String(block.caption ?? "")) };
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

function addTableRows(block, table, setOps) {
  const columns = block.rows[0].map((_, index) => `c${index.toString(36).padStart(3, "0")}`);
  table.format = {
    table_block_column_order: columns,
    table_block_column_header: block.columnHeader,
    table_block_row_header: block.rowHeader,
  };
  if (block.columnWidths) {
    table.format.table_block_column_format = Object.fromEntries(
      columns.map((column, index) => [column, { width: block.columnWidths[index] }]),
    );
  }
  table.content = block.rows.map((row) => {
    const id = crypto.randomUUID();
    const payload = {
      id,
      version: 1,
      type: "table_row",
      parent_id: table.id,
      parent_table: "block",
      alive: true,
      created_time: table.created_time,
      last_edited_time: table.last_edited_time,
      space_id: table.space_id,
      properties: Object.fromEntries(columns.map((column, index) => [column, richTextValue(row[index])])),
    };
    setOps.push({ id, table: "block", path: [], command: "set", args: payload });
    return id;
  });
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

    if (block.type === "table") {
      addTableRows(block, payload, tree.setOps);
    }
    if (block.type === "image") {
      tree.images.push({ payload, filePath: block.filePath });
    }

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
  const tree = { rootIds: [], setOps: [], images: [] };
  walkBlocks(inputBlocks, pageId, spaceId, tree, tree.rootIds);
  return tree;
}
