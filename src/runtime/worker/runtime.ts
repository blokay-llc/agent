import ivm from "isolated-vm";
import { createHash } from "crypto";

// Instala en un contexto nuevo los globals que ven los bloques (console, req, res, args...). Se compila una vez
// por isolate; antes se armaba y compilaba este texto en cada ejecucion.
const BOOTSTRAP = `(function (log, warn, error, query, find, insert, del, update, setDatasource, getFile, fetchRef, btoa, session, form, utils) {
  const opts = { arguments: { copy: true }, result: { promise: true, copy: true } };
  const callAsync = (ref) => async function (...args) {
    const res = await ref.apply(undefined, args, opts);
    if (res?.type == "exception") {
      throw res.content;
    }
    return res;
  };
  const callSync = (ref) => function (...args) {
    const res = ref.apply(undefined, args, opts);
    if (res?.type == "exception") {
      throw res.content;
    }
    return res;
  };
  const logger = (ref) => function (...args) {
    try {
      ref.applyIgnored(undefined, args, { arguments: { copy: true } });
    } catch (e) {
      ref.applyIgnored(undefined, args.map((a) => String(a)), { arguments: { copy: true } });
    }
  };

  const buildChart = (type, result) => {
    if (!result || !result.length)
      return { type, content: { datasets: [], labels: [] } };
    let labels = [];
    let dataSetsLength = Object.values(result[0]).length - 1;
    let datasets = [...new Array(dataSetsLength)].map(() => ({
      label: "",
      vals: [],
    }));

    let headerSet = new Set();
    for (let row of result.slice(0, 100)) {
      for (let key in row) {
        headerSet.add(key);
      }
    }
    const header = Array.from(headerSet);
    for (let row of result) {
      for (let k = 0; k < header.length; k++) {
        let v = row[header[k]];
        if (k == 0) {
          labels.push(v);
          continue;
        } else {
          datasets[k - 1].label = header[k];
          datasets[k - 1].vals.push(v);
        }
      }
    }
    return { type, content: { datasets: datasets, labels } };
  };

  globalThis.global = globalThis;
  globalThis.btoa = btoa;
  globalThis.console = { log: logger(log), warn: logger(warn), error: logger(error) };
  const req = {
    utils: {
      createButton(label, blockKey, form) {
        return {
          html: \`<button type="button" onclick="(e) => e.preventDefault()">\${label}</button>\`,
          text: label,
          click: "openBlock",
          args: {
            blockKey,
            form,
          },
        };
      },
      ...utils,
    },
    query: callAsync(query),
    find: callAsync(find),
    insert: callAsync(insert),
    delete: callAsync(del),
    update: callAsync(update),
    setDatasource: callSync(setDatasource),
    fetch: callAsync(fetchRef),
    session,
    form: form || {},
    getFile: function (...args) {
      return getFile.apply(undefined, args, opts);
    },
  };

  const res = {
    table: (result) => {
      if (!result || !result.length)
        return { type: "table", content: { data: [], header: [] } };
      let headerSet = new Set();
      for (let row of result.slice(0, 100)) {
        for (let key in row) {
          headerSet.add(key);
        }
      }
      const header = Array.from(headerSet);
      for (let i = 0; i < result.length; i++) {
        result[i] = header.map((x) => result[i][x]);
      }
      return { type: "table", content: { data: result, header, form: req.form } };
    },
    json: (json) => ({ type: "json", content: json }),
    error: (message) => ({ type: "message", content: { message, severity: "error" } }),
    message: (message) => ({ type: "message", content: { message, severity: "message" } }),
    value: (result) => ({ type: "value", content: result }),
    chartBar: (result) => buildChart("bar", result),
    chartLine: (result) => buildChart("line", result),
    chartDoughnut: (result) => buildChart("doughnut", result),
  };
  globalThis.req = req;
  globalThis.res = res;
  globalThis.process = {};
  globalThis.args = { ...req, ...res };
})`;

const ENTRY = ` \n function execute() {
        return fn(args, res, req.utils) || null;
    }`;

const MAX_CACHED_SCRIPTS = 200;

// Un isolate por proceso de business con su cache de scripts compilados (bloques y utils). Los scripts se pueden
// correr en cualquier contexto del mismo isolate, asi que cada ejecucion solo crea el contexto (barato).
export class IsolateRuntime {
  public readonly isolate: ivm.Isolate;
  private readonly bootstrap: ivm.Script;
  private readonly scripts = new Map<string, ivm.Script>();
  public lastUsed = Date.now();

  constructor(memoryLimit: number) {
    this.isolate = new ivm.Isolate({ memoryLimit });
    this.bootstrap = this.isolate.compileScriptSync(BOOTSTRAP);
  }

  get disposed() {
    return this.isolate.isDisposed;
  }

  get bootstrapScript() {
    return this.bootstrap;
  }

  // Codigo del bloque + `execute()`, compilado una vez por version del codigo (LRU).
  blockScript(executable: string) {
    return this.cached("b:" + executable, () => executable.replaceAll("export ", "") + ENTRY);
  }

  // Utils del workspace como objeto; pueden llamarse entre si por nombre (mismo closure que antes).
  utilsScript(utils: Record<string, string>) {
    // Solo nombres de variable válidos: la clave se escribe como código.
    const keys = Object.keys(utils || {}).filter((key) => /^[A-Za-z_$][\w$]*$/.test(key));
    if (!keys.length) return null;
    const body = keys.map((key) => `const ${key} = ${String(utils[key])};`).join("\n");
    return this.cached("u:" + body, () => `(function() {\n${body}\nreturn { ${keys.join(", ")} };\n})()`);
  }

  private cached(source: string, build: () => string) {
    const key = createHash("sha1").update(source).digest("base64");
    let script = this.scripts.get(key);
    if (script) {
      this.scripts.delete(key);
    } else {
      script = this.isolate.compileScriptSync(build());
      if (this.scripts.size >= MAX_CACHED_SCRIPTS) {
        const [oldest, old] = this.scripts.entries().next().value!;
        this.scripts.delete(oldest);
        old.release();
      }
    }
    this.scripts.set(key, script);
    return script;
  }

  // false si el isolate no puede correr ni una expresion en `ms` (un bloque lo tiene tomado con un bucle infinito).
  async responsive(ms: number) {
    if (this.disposed) return false;
    let timer: NodeJS.Timeout | undefined;
    const probe = (async () => {
      const ctx = await this.isolate.createContext();
      try {
        await ctx.eval("1");
        return true;
      } finally {
        ctx.release();
      }
    })().catch(() => false);
    const result = await Promise.race([
      probe,
      new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), ms))),
    ]);
    clearTimeout(timer);
    return result;
  }

  dispose() {
    this.scripts.clear();
    if (!this.isolate.isDisposed) this.isolate.dispose();
  }
}
