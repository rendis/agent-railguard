import { XMLParser, XMLValidator } from "fast-xml-parser";
import { UnreadableReportError } from "./report-paths.js";

export type XmlNode = Readonly<Record<string, unknown>>;

/**
 * Parses an XML report with attributes as plain keys and every listed element as an array. Text and
 * attributes stay strings. External entities are refused and internal ones are bounded by the
 * parser's limits.
 */
export function parseXmlReport(format: string, xml: string, repeated: readonly string[]): XmlNode {
  const valid = XMLValidator.validate(xml);
  if (valid !== true) throw new UnreadableReportError(format, `${valid.err.msg} (line ${valid.err.line})`);
  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: "",
    parseTagValue: false,
    parseAttributeValue: false,
    isArray: (name) => repeated.includes(name),
  });
  try {
    return parser.parse(xml) as XmlNode;
  } catch (error) {
    throw new UnreadableReportError(format, error instanceof Error ? error.message : String(error));
  }
}

/** The child elements named `name`, always as an array of nodes. */
export function children(node: unknown, name: string): XmlNode[] {
  if (typeof node !== "object" || node === null) return [];
  const value = (node as XmlNode)[name];
  const list = Array.isArray(value) ? value : value === undefined ? [] : [value];
  return list.map((item) => (typeof item === "object" && item !== null ? (item as XmlNode) : { "#text": String(item) }));
}

/** A string attribute or text value of a node, or `undefined`. */
export function text(node: unknown, name: string): string | undefined {
  if (typeof node !== "object" || node === null) return undefined;
  const value = (node as XmlNode)[name];
  return typeof value === "string" ? value : undefined;
}
