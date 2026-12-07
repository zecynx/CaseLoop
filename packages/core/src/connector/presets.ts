// Preset request templates + response mappings for the three search source
// types (M2 Task 5). Mirrors QueryJudge's M6 presets; the connector CRUD UI
// uses these to pre-fill the create form. Source paths are common field names
// (id/title/category/image_url/price) that users adjust to their own
// index/document shape.
//
// items-path convention: the path points at the results array; a trailing
// [*] returns the array itself (see resolvePath), so `$.data` and `$.data[*]`
// are equivalent — the presets use the explicit `[*]` form.

import type { RequestTpl, ResponseMap } from "./rest";

export interface Preset {
  type: "generic" | "elasticsearch" | "solr";
  name: string;
  requestTpl: RequestTpl;
  responseMap: ResponseMap;
}

export const CONNECTOR_PRESETS: Preset[] = [
  {
    type: "generic",
    name: "Generic REST",
    // GET with the query text and size as query params; results live in a
    // top-level `data` array (adjust items to `$.results[*]` etc. as needed).
    requestTpl: {
      method: "GET",
      path: "",
      headers: {},
      queryParams: { q: "{{query}}", size: "{{size}}" },
      body: null,
    },
    responseMap: {
      items: "$.data[*]",
      fields: {
        item_id: "$.id",
        title: "$.title",
        category: "$.category",
        imageUrl: "$.image_url",
        price: "$.price",
      },
    },
  },
  {
    type: "elasticsearch",
    name: "Elasticsearch",
    // POST a match query. The body uses {{query_json}} (JSON-escaped, no
    // surrounding quotes) so any query text keeps the body valid JSON —
    // raw {{query}} would break on `"` or `\`.
    requestTpl: {
      method: "POST",
      path: "/_search",
      headers: {},
      queryParams: {},
      body: '{"size": {{size}}, "query": {"match": {"title": "{{query_json}}"}}}',
    },
    responseMap: {
      // Hits carry the document under `_source`.
      items: "$.hits.hits[*]",
      fields: {
        item_id: "$._source.id",
        title: "$._source.title",
        category: "$._source.category",
        imageUrl: "$._source.image_url",
        price: "$._source.price",
      },
    },
  },
  {
    type: "solr",
    name: "Solr",
    // GET /select with q/rows; `wt: json` asks Solr for a JSON body.
    requestTpl: {
      method: "GET",
      path: "/select",
      headers: {},
      queryParams: { q: "{{query}}", rows: "{{size}}", wt: "json" },
      body: null,
    },
    responseMap: {
      items: "$.response.docs[*]",
      fields: {
        item_id: "$.id",
        title: "$.title",
        category: "$.category",
        imageUrl: "$.image_url",
        price: "$.price",
      },
    },
  },
];
