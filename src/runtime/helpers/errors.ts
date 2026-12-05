// Formato de error que ya consumen el backend, el SDK y el editor.

export const createException = (name: string, message: string = "", description: string = ""): any => ({
  type: "exception",
  content: { name, message, key: null, description },
});

export function handleException(err: any, block: any) {
  const response = {
    type: "exception",
    content: {
      name: err?.name || "Function Error",
      message: err?.sqlMessage || err?.message || "Unexpected Error",
      key: null,
      description: "",
    },
  };

  if (err?.sql) {
    response.content.name = "SQL_ERROR";
    response.content.description = err.sql;
  } else if (err?.show) {
    response.content.key = err.key;
  }

  if (err?.name === "TypeError") {
    response.content.name = `Error on endpoint "${block?.key}"`;
    response.content.description = err.description;
  }
  if (err?.stack && !response.content.description) {
    const occurrence = String(err.stack)
      .split("\n")
      .find((l: string) => l.includes("at fn"));
    if (occurrence) {
      response.content.description = `Error on line ${occurrence.replace("evalmachine.<anonymous>", "").trim()}`;
    }
  }
  return response;
}
