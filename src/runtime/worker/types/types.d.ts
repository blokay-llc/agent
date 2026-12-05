export type QueryReplacements = {
  [x: string | number | symbol]: unknown;
};

export type Utils = {
  [x: string | number | symbol]: any;
};

export type FetchParams = {
  [x: string | number | symbol]: unknown;
};

export type Session = {
  id: string;
  email: string;
  name: string;
  extra1: string; // you can use this field for dynamic queries based on the user connected
  extra2: string;
  extra3: string;
} | null;

export interface Args extends Request, Response {}

export interface Request {
  utils: Utils;
  session?: Session;
  // input vars
  form?: any; // values filled by the user
  getFile: (
    name: string
  ) => Promise<{ content: string; fileName: string; buffer: any }>;
  // database methods
  setDatasource: (datasourceName: any) => Boolean;
  find: (sql: string, jsonReplacements?: QueryReplacements) => Promise<any>; // json object
  query: (sql: string, jsonReplacements?: QueryReplacements) => Promise<any>; // array of rows with json objects
  insert: (sql: string, jsonReplacements?: QueryReplacements) => Promise<void>;
  delete: (sql: string, jsonReplacements?: QueryReplacements) => Promise<void>;
  update: (sql: string, jsonReplacements?: QueryReplacements) => Promise<void>;
  // utils methods
  fetch: (url: string, params: FetchParams) => Promise<any>;
}

interface IBlock {
  id: string;
  name: string;
  key: string;
  interfaceRequest: string;
  interfaceResponse: string;
  folder: string;
  description: string;
  synapse: string;
  workspaceId?: string;
  executable?: string;
  update: (block: any) => Promise<IBlock>;
  reload: () => Promise<IBlock>;
  isNew?: boolean;
}
