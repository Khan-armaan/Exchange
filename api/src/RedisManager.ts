
import { RedisClientType, createClient } from "redis";
import { MessageFromOrderbook } from "./types";
import { MessageToEngine } from "./types/to";

export class RedisManager {
    private client: RedisClientType;
    private publisher: RedisClientType;
    private static instance: RedisManager;

    private constructor() {
        this.client = createClient();  //client to subscribe from the pub/sub
        this.client.connect(); 
        this.publisher = createClient(); // publisher to publish on the queue or the pub/sub
        this.publisher.connect();
    }

    public static getInstance() {
        if (!this.instance)  {
            this.instance = new RedisManager();
        }
        return this.instance;
    }
  

    // This send and await method sends message to the engine via a redis queure and waits for a response
    // It uses a unique client ID to subscribe to the response channel
    // The response is expected to be in the format of MessageFromOrderbook
    // The message is sent to the "messages" queue for processing by the engine
    // The response is resolved when the engine publishes a message to the unique client ID channel
    // This allows for asynchronous communication between the API and the engine
    // The response is expected to be in the format of MessageFromOrderbook
    // The client ID is generated randomly to ensure uniqueness
    // The client subscribes to the response channel and waits for a message
    // When a message is received, the client unsubscribes and resolves the promise with the parsed message
    // This allows the API to send messages to the engine and receive responses in a non-blocking manner
    // The client ID is used to ensure that the response is matched with the correct request
    // The response is expected to be in the format of MessageFromOrderbook
    // The client ID is generated randomly to ensure uniqueness
    // The client subscribes to the response channel and waits for a message
   
        public sendAndAwait(message: MessageToEngine) {
            return new Promise<MessageFromOrderbook>((resolve) => {
                const id = this.getRandomClientId();
                // subscribe to a pub/sub channel with a unique ID
                this.client.subscribe(id, (message) => {  // this is the callback function when called when we get the message back from the publisher
                    
                    this.client.unsubscribe(id);  // had to unsubscribe when the message is received
                    resolve(JSON.parse(message));
                });
                this.publisher.lPush("messages", JSON.stringify({ clientId: id, message }));
            });
        }

    public getRandomClientId() {
        return Math.random().toString(36).substring(2, 15) + Math.random().toString(36).substring(2, 15);
    }

} 