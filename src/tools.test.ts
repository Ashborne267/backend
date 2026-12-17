import { expect, it } from "vitest";
import { exitToolPaths } from "./tools.js";

it("exposes all withdrawal planning, migration quote and watch routes in OpenAPI paths", () => {
  const paths = exitToolPaths();
  expect(Object.keys(paths)).toEqual([
    "/v1/withdrawals/readiness",
    "/v1/withdrawals/plan",
    "/v1/migrations/quote",
    "/v1/watches",
    "/v1/watches/summary",
    "/v1/watches/{id}",
    "/v1/watches/{id}/remove",
    "/v1/watches/{id}/rearm",
    "/v1/watches/{id}/seen",
  ]);
  expect(paths["/v1/withdrawals/plan"].post.requestBody.content["application/json"].schema).toMatchObject({
    required: expect.arrayContaining(["owner", "epoch", "targetRaw"]),
  });
  expect(paths["/v1/migrations/quote"].post.requestBody.content["application/json"].schema).toMatchObject({
    required: expect.arrayContaining(["owner", "epoch", "sharesRaw"]),
  });
  expect(paths["/v1/watches"].parameters).toEqual(
    expect.arrayContaining([expect.objectContaining({ name: "X-Watch-Key", in: "header" })]),
  );
  expect(paths["/v1/watches/{id}"].get.responses["200"]).toBeDefined();
  expect(paths["/v1/watches/{id}/remove"].post.responses["200"]).toBeDefined();
  expect(paths["/v1/watches/{id}/rearm"].post.responses["200"]).toBeDefined();
  expect(paths["/v1/watches/{id}/seen"].post.requestBody.content["application/json"].schema).toMatchObject({
    required: ["notification"],
  });
});
