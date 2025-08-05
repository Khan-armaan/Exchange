import fs from "fs";
import { RedisManager } from "../RedisManager";
import { ORDER_UPDATE, TRADE_ADDED } from "../types/index";
import { CANCEL_ORDER, CREATE_ORDER, GET_DEPTH, GET_OPEN_ORDERS, MessageFromApi, ON_RAMP } from "../types/fromApi";
import { Fill, Order, Orderbook } from "./Orderbook";

//TODO: Avoid floats everywhere, use a decimal similar to the PayTM project for every currency
export const BASE_CURRENCY = "INR";

/**
 * Represents user's balance for different assets
 * Each user has available balance (free to use) and locked balance (in open orders)
 */
interface UserBalance {
    [key: string]: {
        available: number;  // Available balance for trading
        locked: number;     // Balance locked in open orders
    }
}

/**
 * Engine class - The core trading engine that manages all exchange operations
 * 
 * Responsibilities:
 * - Manages multiple orderbooks (trading pairs)
 * - Handles user balance tracking and fund locking
 * - Processes incoming API messages (orders, cancellations, queries)
 * - Coordinates real-time updates via Redis to database and WebSocket clients
 * - Maintains system state through periodic snapshots for crash recovery
 * - Ensures trade execution integrity and prevents double-spending
 */
export class Engine {
    private orderbooks: Orderbook[] = []; // Array storing all trading pair orderbooks
    private balances: Map<string, UserBalance> = new Map(); // User balance tracking

    /**
     * Engine constructor - Initializes the trading engine
     * if the new object is being initialized that means the engine is starting fresh
     * Process:
     * 1. Attempts to load previous state from snapshot.json file
     * 2. If snapshot exists: Restores orderbooks and user balances from saved state
     * 3. If no snapshot: Creates default TATA_INR orderbook and sets up demo balances
     * 4. Starts automatic snapshot saving every 3 seconds for crash recovery
     * 
     * The snapshot mechanism ensures the engine can recover from crashes without losing:
     * - Open orders in all orderbooks
     * - User account balances
     * - Trade history and last trade IDs
     */
    constructor() {
        let snapshot = null
        try {
            // Only load snapshot if WITH_SNAPSHOT environment variable is set
            if (process.env.WITH_SNAPSHOT) {
                snapshot = fs.readFileSync("./snapshot.json"); // Reading snapshot file synchronously
            }
        } catch (e) {
            console.log("No snapshot found");
        }

        if (snapshot) {
            // Restore system state from snapshot
            const snapshotSnapshot = JSON.parse(snapshot.toString());
            this.orderbooks = snapshotSnapshot.orderbooks.map((o: any) => new Orderbook(o.baseAsset, o.bids, o.asks, o.lastTradeId, o.currentPrice));
            this.balances = new Map(snapshotSnapshot.balances);
        } else {
            // Initialize fresh system with default orderbook and demo balances
            this.orderbooks = [new Orderbook(`TATA`, [], [], 0, 0)];
            this.setBaseBalances();
        }
        // Auto-save system state every 3 seconds
        setInterval(() => {
            this.saveSnapshot();
        }, 1000 * 3);
    }
    
    /**
     * Saves current engine state to disk for crash recovery
     * 
     * Creates a JSON snapshot containing:
     * - All orderbook states (orders, trade IDs, prices)
     * - All user balances (available and locked funds)
     * 
     * This runs every 3 seconds automatically to ensure minimal data loss on crash
     */
    // functions inside a class in javascript does not need a function keyword
    saveSnapshot() {
        const snapshotSnapshot = {
            orderbooks: this.orderbooks.map(o => o.getSnapshot()),
            balances: Array.from(this.balances.entries())
        }
        fs.writeFileSync("./snapshot.json", JSON.stringify(snapshotSnapshot));
    }

    /**
     * Main message processor - Routes incoming API messages to appropriate handlers
     * 
     * Handles these message types:
     * - CREATE_ORDER: Process new buy/sell orders
     * - CANCEL_ORDER: Cancel existing orders and unlock funds
     * - GET_OPEN_ORDERS: Retrieve user's active orders
     * - ON_RAMP: Add funds to user account
     * - GET_DEPTH: Get current market depth (orderbook state)
     * 
     * Each operation includes proper error handling and sends responses back to API via Redis
     * 
     * @param message - The incoming message from API layer
     * @param clientId - Unique identifier for the API client (for response routing)
     */
    process({ message, clientId }: {message: MessageFromApi, clientId: string}) {
        switch (message.type) {
            case CREATE_ORDER:
                try {
                    // Process new order: validate funds, execute trades, update balances
                    const { executedQty, fills, orderId } = this.createOrder(message.data.market, message.data.price, message.data.quantity, message.data.side, message.data.userId);
                    RedisManager.getInstance().sendToApi(clientId, {
                        type: "ORDER_PLACED",
                        payload: {
                            orderId,
                            executedQty,
                            fills
                        }
                    });
                } catch (e) {
                    console.log(e);
                    // Send error response if order creation fails
                    RedisManager.getInstance().sendToApi(clientId, {
                        type: "ORDER_CANCELLED",
                        payload: {
                            orderId: "",
                            executedQty: 0,
                            remainingQty: 0
                        }
                    });
                }
                break;
            case CANCEL_ORDER:
                try {
                    // Cancel order process: find order, remove from orderbook, unlock funds
                    const orderId = message.data.orderId;
                    const cancelMarket = message.data.market;
                    const cancelOrderbook = this.orderbooks.find(o => o.ticker() === cancelMarket);
                    const quoteAsset = cancelMarket.split("_")[1];
                    if (!cancelOrderbook) {
                        throw new Error("No orderbook found");
                    }

                    // Find the order in either bids or asks
                    const order = cancelOrderbook.asks.find(o => o.orderId === orderId) || cancelOrderbook.bids.find(o => o.orderId === orderId);
                    if (!order) {
                        console.log("No order found");
                        throw new Error("No order found");
                    }

                    if (order.side === "buy") {
                        // Cancel buy order: unlock quote currency (INR) that was reserved
                        const price = cancelOrderbook.cancelBid(order)
                        const leftQuantity = (order.quantity - order.filled) * order.price;
                        //@ts-ignore
                        this.balances.get(order.userId)[BASE_CURRENCY].available += leftQuantity;
                        //@ts-ignore
                        this.balances.get(order.userId)[BASE_CURRENCY].locked -= leftQuantity;
                        if (price) {
                            this.sendUpdatedDepthAt(price.toString(), cancelMarket);
                        }
                    } else {
                        // Cancel sell order: unlock base asset (TATA) that was reserved
                        const price = cancelOrderbook.cancelAsk(order)
                        const leftQuantity = order.quantity - order.filled;
                        //@ts-ignore
                        this.balances.get(order.userId)[quoteAsset].available += leftQuantity;
                        //@ts-ignore
                        this.balances.get(order.userId)[quoteAsset].locked -= leftQuantity;
                        if (price) {
                            this.sendUpdatedDepthAt(price.toString(), cancelMarket);
                        }
                    }

                    RedisManager.getInstance().sendToApi(clientId, {
                        type: "ORDER_CANCELLED",
                        payload: {
                            orderId,
                            executedQty: 0,
                            remainingQty: 0
                        }
                    });
                    
                } catch (e) {
                    console.log("Error hwile cancelling order", );
                    console.log(e);
                }
                break;
            case GET_OPEN_ORDERS:
                try {
                    // Retrieve all active orders for a specific user in a market
                    const openOrderbook = this.orderbooks.find(o => o.ticker() === message.data.market);
                    if (!openOrderbook) {
                        throw new Error("No orderbook found");
                    }
                    const openOrders = openOrderbook.getOpenOrders(message.data.userId);

                    RedisManager.getInstance().sendToApi(clientId, {
                        type: "OPEN_ORDERS",
                        payload: openOrders
                    }); 
                } catch(e) {
                    console.log(e);
                }
                break;
            case ON_RAMP:
                // Add funds to user account (deposit money)
                const userId = message.data.userId;
                const amount = Number(message.data.amount);
                this.onRamp(userId, amount);
                break;
            case GET_DEPTH:
                try {
                    // Get current market depth (orderbook snapshot for price display)
                    const market = message.data.market;
                    const orderbook = this.orderbooks.find(o => o.ticker() === market);
                    if (!orderbook) {
                        throw new Error("No orderbook found");
                    }
                    RedisManager.getInstance().sendToApi(clientId, {
                        type: "DEPTH",
                        payload: orderbook.getDepth()
                    });
                } catch (e) {
                    console.log(e);
                    // Send empty depth if orderbook not found
                    RedisManager.getInstance().sendToApi(clientId, {
                        type: "DEPTH",
                        payload: {
                            bids: [],
                            asks: []
                        }
                    });
                }
                break;
        }
    }

    /**
     * Adds a new trading pair orderbook to the engine
     * Used to support additional markets beyond the default TATA_INR
     * 
     * @param orderbook - The new orderbook instance to add
     */
    addOrderbook(orderbook: Orderbook) {
        this.orderbooks.push(orderbook);
    }

    /**
     * Core order creation and execution method
     * 
     * Complete order processing flow:
     * 1. Find the appropriate orderbook for the trading pair
     * 2. Extract base asset (TATA) and quote asset (INR) from market symbol
     * 3. Validate user has sufficient funds and lock them
     * 4. Create order object with unique ID
     * 5. Add order to orderbook and attempt matching
     * 6. Update balances based on executed trades
     * 7. Queue database updates for persistence
     * 8. Send real-time updates to WebSocket clients
     * 9. Return execution summary
     * 
     * @param market - Trading pair symbol (e.g., "TATA_INR")
     * @param price - Order price per unit
     * @param quantity - Number of units to buy/sell
     * @param side - "buy" or "sell"
     * @param userId - ID of user placing the order
     * @returns Object containing executed quantity, fills array, and order ID
     */
    createOrder(market: string, price: string, quantity: string, side: "buy" | "sell", userId: string) {
        // Find orderbook and extract asset information
        const orderbook = this.orderbooks.find(o => o.ticker() === market)
        const baseAsset = market.split("_")[0];  // e.g., "TATA"
        const quoteAsset = market.split("_")[1]; // e.g., "INR"

        if (!orderbook) {
            throw new Error("No orderbook found");
        }

        // Validate and lock user funds before order processing
        this.checkAndLockFunds(baseAsset, quoteAsset, side, userId, quoteAsset, price, quantity);

        // Create order with unique random ID
        const order: Order = {
            price: Number(price),
            quantity: Number(quantity),
            orderId: Math.random().toString(36).substring(2, 15) + Math.random().toString(36).substring(2, 15),
            filled: 0,
            side,
            userId
        }
        
        // Execute order matching in the orderbook
        const { fills, executedQty } = orderbook.addOrder(order);
        
        // Update user balances based on trade executions
        this.updateBalance(userId, baseAsset, quoteAsset, side, fills, executedQty);

        // Send updates to various systems
        this.createDbTrades(fills, market, userId);        // Database trade records
        this.updateDbOrders(order, executedQty, fills, market); // Database order updates
        this.publisWsDepthUpdates(fills, price, side, market);  // WebSocket depth updates
        this.publishWsTrades(fills, userId, market);            // WebSocket trade updates
        
        return { executedQty, fills, orderId: order.orderId };
    }

    /**
     * Queues order updates to be sent to the database via Redis
     * 
     * Creates two types of order updates:
     * 1. Update for the taker's order (the one just placed)
     * 2. Updates for all maker orders that got filled
     * 
     * This ensures the database reflects the current state of all orders
     * 
     * @param order - The taker order that was just processed
     * @param executedQty - Amount of the order that was filled
     * @param fills - Array of all trade executions
     * @param market - Trading pair symbol
     */
    updateDbOrders(order: Order, executedQty: number, fills: Fill[], market: string) {
        // Update the taker's order in database
        RedisManager.getInstance().pushMessage({
            type: ORDER_UPDATE,
            data: {
                orderId: order.orderId,
                executedQty: executedQty,
                market: market,
                price: order.price.toString(),
                quantity: order.quantity.toString(),
                side: order.side,
            }
        });

        // Update all maker orders that were partially/fully filled
        fills.forEach(fill => {
            RedisManager.getInstance().pushMessage({
                type: ORDER_UPDATE,
                data: {
                    orderId: fill.markerOrderId,
                    executedQty: fill.qty
                }
            });
        });
    }

    /**
     * Creates database records for all executed trades
     * 
     * Each fill (trade execution) creates a permanent trade record containing:
     * - Market, trade ID, execution price and quantity
     * - Buyer/seller maker indicator (who provided liquidity)
     * - Timestamp for trade history
     * 
     * These records are used for:
     * - Trade history display
     * - Market data feeds  
     * - Regulatory compliance
     * - Fee calculations
     * 
     * @param fills - Array of trade executions to record
     * @param market - Trading pair symbol
     * @param userId - ID of the taker (user who triggered trades)
     */
    createDbTrades(fills: Fill[], market: string, userId: string) {
        fills.forEach(fill => {
            RedisManager.getInstance().pushMessage({
                type: TRADE_ADDED,
                data: {
                    market: market,
                    id: fill.tradeId.toString(),
                    isBuyerMaker: fill.otherUserId === userId, // TODO: Is this right? - Indicates if buyer was the maker (liquidity provider)
                    price: fill.price,
                    quantity: fill.qty.toString(),
                    quoteQuantity: (fill.qty * Number(fill.price)).toString(), // Total value in quote currency
                    timestamp: Date.now()
                }
            });
        });
    }

    /**
     * Publishes real-time trade notifications to WebSocket clients
     * 
     * Sends trade data to the `trade@{market}` channel so connected clients
     * can see live trade executions in real-time. This powers:
     * - Live trade feeds on trading interfaces
     * - Recent trades lists
     * - Price tickers and charts
     * 
     * @param fills - Array of trade executions to broadcast
     * @param userId - ID of the taker user
     * @param market - Trading pair symbol
     */
    publishWsTrades(fills: Fill[], userId: string, market: string) {
        fills.forEach(fill => {
            RedisManager.getInstance().publishMessage(`trade@${market}`, {
                stream: `trade@${market}`,
                data: {
                    e: "trade",                              // Event type
                    t: fill.tradeId,                         // Trade ID
                    m: fill.otherUserId === userId,          // TODO: Is this right? - Market maker flag
                    p: fill.price,                           // Execution price
                    q: fill.qty.toString(),                  // Quantity traded
                    s: market,                               // Market symbol
                }
            });
        });
    }

    /**
     * Sends orderbook depth update for a specific price level
     * 
     * Used when orders are cancelled to notify WebSocket clients that
     * the quantity available at a specific price has changed.
     * 
     * If no orders exist at that price, sends "0" quantity to indicate
     * the price level should be removed from displays.
     * 
     * @param price - The price level that changed
     * @param market - Trading pair symbol
     */
    sendUpdatedDepthAt(price: string, market: string) {
        const orderbook = this.orderbooks.find(o => o.ticker() === market);
        if (!orderbook) {
            return;
        }
        const depth = orderbook.getDepth();
        const updatedBids = depth?.bids.filter(x => x[0] === price);
        const updatedAsks = depth?.asks.filter(x => x[0] === price);
        
        RedisManager.getInstance().publishMessage(`depth@${market}`, {
            stream: `depth@${market}`,
            data: {
                // Send current quantity or "0" if no orders at this price
                a: updatedAsks.length ? updatedAsks : [[price, "0"]],
                b: updatedBids.length ? updatedBids : [[price, "0"]],
                e: "depth"
            }
        });
    }

    /**
     * Publishes real-time orderbook depth updates to WebSocket clients
     * 
     * After trades execute, the orderbook depth changes at various price levels.
     * This method identifies which price levels were affected and sends updates
     * so trading interfaces can update their orderbook displays in real-time.
     * 
     * For buy orders: Updates ask prices that got filled + the new bid price
     * For sell orders: Updates bid prices that got filled + the new ask price
     * 
     * @param fills - Array of trade executions that occurred
     * @param price - Price of the order that was placed
     * @param side - Whether it was a buy or sell order
     * @param market - Trading pair symbol
     */
    publisWsDepthUpdates(fills: Fill[], price: string, side: "buy" | "sell", market: string) {
        const orderbook = this.orderbooks.find(o => o.ticker() === market);
        if (!orderbook) {
            return;
        }
        const depth = orderbook.getDepth();
        if (side === "buy") {
            // For buy orders: asks got consumed, and a new bid might be added
            const updatedAsks = depth?.asks.filter(x => fills.map(f => f.price).includes(x[0].toString()));
            const updatedBid = depth?.bids.find(x => x[0] === price);
            console.log("publish ws depth updates")
            RedisManager.getInstance().publishMessage(`depth@${market}`, {
                stream: `depth@${market}`,
                data: {
                    a: updatedAsks,  // Ask prices that changed
                    b: updatedBid ? [updatedBid] : [],  // New/updated bid price
                    e: "depth"
                }
            });
        }
        if (side === "sell") {
            // For sell orders: bids got consumed, and a new ask might be added
           const updatedBids = depth?.bids.filter(x => fills.map(f => f.price).includes(x[0].toString()));
           const updatedAsk = depth?.asks.find(x => x[0] === price);
           console.log("publish ws depth updates")
           RedisManager.getInstance().publishMessage(`depth@${market}`, {
               stream: `depth@${market}`,
               data: {
                   a: updatedAsk ? [updatedAsk] : [],   // New/updated ask price
                   b: updatedBids,  // Bid prices that changed
                   e: "depth"
               }
           });
        }
    }

    /**
     * Updates user balances after trade executions
     * 
     * This is the critical balance management system that ensures:
     * 1. Buyers receive the base asset (TATA) and pay quote currency (INR)
     * 2. Sellers receive quote currency (INR) and give up base asset (TATA)
     * 3. Locked funds are properly unlocked and transferred
     * 4. Available balances are updated correctly
     * 
     * The balance updates happen atomically for each fill to maintain consistency.
     * 
     * @param userId - ID of the taker (user who placed the order)
     * @param baseAsset - Asset being traded (e.g., "TATA")
     * @param quoteAsset - Pricing currency (e.g., "INR")  
     * @param side - Whether taker was buying or selling
     * @param fills - Array of all trade executions
     * @param executedQty - Total quantity that was filled (not used in this method)
     */
    updateBalance(userId: string, baseAsset: string, quoteAsset: string, side: "buy" | "sell", fills: Fill[], executedQty: number) {
        if (side === "buy") {
            // Taker is buying: they get base asset, pay quote currency
            fills.forEach(fill => {
                // Seller (maker) receives quote currency payment
                //@ts-ignore
                this.balances.get(fill.otherUserId)[quoteAsset].available = this.balances.get(fill.otherUserId)?.[quoteAsset].available + (fill.qty * fill.price);

                // Buyer (taker) pays from their locked quote currency 
                //@ts-ignore
                this.balances.get(userId)[quoteAsset].locked = this.balances.get(userId)?.[quoteAsset].locked - (fill.qty * fill.price);

                // Seller (maker) gives up base asset from their locked balance
                //@ts-ignore
                this.balances.get(fill.otherUserId)[baseAsset].locked = this.balances.get(fill.otherUserId)?.[baseAsset].locked - fill.qty;

                // Buyer (taker) receives base asset
                //@ts-ignore
                this.balances.get(userId)[baseAsset].available = this.balances.get(userId)?.[baseAsset].available + fill.qty;

            });
            
        } else {
            // Taker is selling: they get quote currency, give up base asset
            fills.forEach(fill => {
                // Buyer (maker) pays from their locked quote currency
                //@ts-ignore
                this.balances.get(fill.otherUserId)[quoteAsset].locked = this.balances.get(fill.otherUserId)?.[quoteAsset].locked - (fill.qty * fill.price);

                // Seller (taker) receives quote currency payment
                //@ts-ignore
                this.balances.get(userId)[quoteAsset].available = this.balances.get(userId)?.[quoteAsset].available + (fill.qty * fill.price);

                // Buyer (maker) receives base asset
                //@ts-ignore
                this.balances.get(fill.otherUserId)[baseAsset].available = this.balances.get(fill.otherUserId)?.[baseAsset].available + fill.qty;

                // Seller (taker) gives up base asset from their locked balance
                //@ts-ignore
                this.balances.get(userId)[baseAsset].locked = this.balances.get(userId)?.[baseAsset].locked - (fill.qty);

            });
        }
    }

    /**
     * Validates user has sufficient funds and locks them for order execution
     * 
     * This prevents double-spending by ensuring users can't place orders
     * for more assets than they own. Funds are locked immediately when
     * orders are placed, then unlocked/transferred when trades execute.
     * 
     * For buy orders: Locks quote currency (INR) = quantity × price
     * For sell orders: Locks base asset (TATA) = quantity
     * 
     * @param baseAsset - The asset being traded
     * @param quoteAsset - The pricing currency  
     * @param side - "buy" or "sell"
     * @param userId - User placing the order
     * @param asset - Asset to check (unused parameter)
     * @param price - Order price
     * @param quantity - Order quantity
     * @throws Error if insufficient funds
     */
    checkAndLockFunds(baseAsset: string, quoteAsset: string, side: "buy" | "sell", userId: string, asset: string, price: string, quantity: string) {
        if (side === "buy") {
            // For buy orders: need quote currency to pay for purchase
            if ((this.balances.get(userId)?.[quoteAsset]?.available || 0) < Number(quantity) * Number(price)) {
                throw new Error("Insufficient funds");
            }
            // Lock the required quote currency amount
            //@ts-ignore
            this.balances.get(userId)[quoteAsset].available = this.balances.get(userId)?.[quoteAsset].available - (Number(quantity) * Number(price));
            
            //@ts-ignore
            this.balances.get(userId)[quoteAsset].locked = this.balances.get(userId)?.[quoteAsset].locked + (Number(quantity) * Number(price));
        } else {
            // For sell orders: need base asset to sell
            if ((this.balances.get(userId)?.[baseAsset]?.available || 0) < Number(quantity)) {
                throw new Error("Insufficient funds");
            }
            // Lock the required base asset quantity
            //@ts-ignore
            this.balances.get(userId)[baseAsset].available = this.balances.get(userId)?.[baseAsset].available - (Number(quantity));
            
            //@ts-ignore
            this.balances.get(userId)[baseAsset].locked = this.balances.get(userId)?.[baseAsset].locked + Number(quantity);
        }
    }

    /**
     * Adds funds to a user's account (deposit/on-ramp functionality)
     * 
     * This simulates users depositing money into their exchange account.
     * In a real system, this would be triggered after:
     * - Bank transfers are confirmed
     * - Credit card payments are processed  
     * - Cryptocurrency deposits are received
     * 
     * Creates new user balance if user doesn't exist.
     * 
     * @param userId - User receiving the funds
     * @param amount - Amount of base currency (INR) to add
     */
    onRamp(userId: string, amount: number) {
        const userBalance = this.balances.get(userId);
        if (!userBalance) {
            // Create new user with initial balance
            this.balances.set(userId, {
                [BASE_CURRENCY]: {
                    available: amount,
                    locked: 0
                }
            });
        } else {
            // Add to existing user's balance
            userBalance[BASE_CURRENCY].available += amount;
        }
    }

    /**
     * Sets up demo user accounts with initial balances for testing
     * 
     * Creates three demo users (IDs: "1", "2", "5") each with:
     * - 10,000,000 INR (quote currency for buying)
     * - 10,000,000 TATA shares (base asset for selling)
     * 
     * This allows immediate testing without requiring manual fund deposits.
     * In production, users would start with zero balances and deposit funds.
     */
    setBaseBalances() {
        this.balances.set("1", {
            [BASE_CURRENCY]: {
                available: 10000000,
                locked: 0
            },
            "TATA": {
                available: 10000000,
                locked: 0
            }
        });

        this.balances.set("2", {
            [BASE_CURRENCY]: {
                available: 10000000,
                locked: 0
            },
            "TATA": {
                available: 10000000,
                locked: 0
            }
        });

        this.balances.set("5", {
            [BASE_CURRENCY]: {
                available: 10000000,
                locked: 0
            },
            "TATA": {
                available: 10000000,
                locked: 0
            }
        });
    }

}