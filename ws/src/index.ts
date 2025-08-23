import { WebSocketServer } from "ws";
import { UserManager } from "./UserManager";

const wss = new WebSocketServer({ port: 3001 });

wss.on("connection", (ws) => { //callback when a new client connects
    UserManager.getInstance().addUser(ws);
});

