// pnpm test (ts-node, sin chequeo de tipos)
import { test } from "node:test";
import assert from "node:assert/strict";
import { showplanInspection } from "../../src/runtime/worker/conn/mssql.ts";

const plan = (type: string, body: string) =>
  `<ShowPlanXML><BatchSequence><Batch><Statements><StmtSimple StatementType="${type}">${body}</StmtSimple></Statements></Batch></BatchSequence></ShowPlanXML>`;

test("SHOWPLAN_XML: tablas, columnas y lectura", () => {
  const xml = plan(
    "SELECT",
    `<RelOp PhysicalOp="Clustered Index Scan"><OutputList>
      <ColumnReference Database="[shop]" Schema="[dbo]" Table="[users]" Alias="[u]" Column="email" />
      <ColumnReference Database="[shop]" Schema="[dbo]" Table="[users]" Column="id"/>
    </OutputList><IndexScan><Object Database="[shop]" Schema="[dbo]" Table="[users]" Index="[PK_users]" /></IndexScan></RelOp>`
  );
  const res = showplanInspection(xml);
  assert.deepEqual(res.tables, ["users"]);
  assert.equal(res.writes, false);
  assert.deepEqual(res.columns, [
    { table: "users", column: "email" },
    { table: "users", column: "id" },
  ]);
});

test("SHOWPLAN_XML: escrituras, SELECT INTO y temporales", () => {
  assert.equal(showplanInspection(plan("UPDATE", `<RelOp PhysicalOp="Clustered Index Update"/>`)).writes, true);
  assert.equal(showplanInspection(plan("SELECT INTO", "")).writes, true);
  assert.equal(showplanInspection(plan("CREATE TABLE", "")).writes, true);
  const temp = showplanInspection(plan("SELECT", `<Object Table="[#tmp]" /><Object Table="[orders]" />`));
  assert.deepEqual(temp.tables, ["orders"]);
});
