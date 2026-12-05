import net from "net";
import type { Client, ConnectConfig } from "ssh2";
import { sameUserPeer } from "../../helpers/sandbox";

// Tunel SSH: escucha en 127.0.0.1:<puerto libre del SO> y reenvia cada socket a dstHost:dstPort por SSH.
// El puerto local no cambia si el SSH se cae: la sesion se reabre sola con la siguiente conexion del pool,
// asi el pool de la BD no se rehace. keepalive detecta sesiones muertas (~45 s) aunque no haya trafico.
export class SshTunnel {
  public port = 0;
  private server: net.Server | null = null;
  private ssh: Client | null = null;
  private connecting: Promise<Client> | null = null;
  private closed = false;

  constructor(
    private sshConfig: ConnectConfig,
    private dstHost: string,
    private dstPort: number
  ) {}

  async open() {
    await this.session(); // credenciales malas fallan aqui y no en la primera consulta
    const server = net.createServer((socket) => {
      // Escucha en loopback: con uids por business, solo entra quien corre con el mismo uid que este proceso.
      if (!sameUserPeer(socket.remotePort, this.port)) return socket.destroy();
      this.forward(socket);
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    server.on("error", (err) => console.log("SSH tunnel server error", err.message));
    this.server = server;
    this.port = (server.address() as net.AddressInfo).port;
  }

  // Una sola sesion; si se cerro, la siguiente llamada abre otra (las concurrentes esperan la misma).
  private session(): Promise<Client> {
    if (this.ssh) return Promise.resolve(this.ssh);
    if (!this.connecting) {
      this.connecting = new Promise<Client>((resolve, reject) => {
        const { Client } = require("ssh2") as typeof import("ssh2");
        const conn = new Client();
        conn.once("ready", () => {
          this.ssh = conn;
          resolve(conn);
        });
        conn.on("error", (err) => {
          console.log("SSH tunnel error", err.message);
          reject(err);
        });
        conn.once("close", () => {
          if (this.ssh === conn) this.ssh = null;
          reject(new Error("SSH connection closed"));
        });
        conn.connect({ readyTimeout: 20000, keepaliveInterval: 15000, keepaliveCountMax: 3, ...this.sshConfig });
      }).finally(() => {
        this.connecting = null;
      });
    }
    return this.connecting;
  }

  private async forward(socket: net.Socket) {
    socket.on("error", () => socket.destroy());
    if (this.closed) return socket.destroy();
    try {
      const ssh = await this.session();
      if (socket.destroyed) return;
      ssh.forwardOut("127.0.0.1", socket.remotePort || 0, this.dstHost, this.dstPort, (err, stream) => {
        if (err) return socket.destroy();
        stream.on("error", () => socket.destroy());
        socket.on("close", () => stream.destroy());
        socket.pipe(stream).pipe(socket);
      });
    } catch {
      socket.destroy();
    }
  }

  close() {
    this.closed = true;
    this.server?.close();
    this.ssh?.end();
    this.server = null;
    this.ssh = null;
  }
}
