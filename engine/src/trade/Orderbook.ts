import { BASE_CURRENCY } from "./Engine";

/**
 * Represents a single order in the orderbook
 * Contains all information needed to track and execute an order
 */
export interface Order {
    price: number;        // Price per unit the user wants to buy/sell at
    quantity: number;     // Total quantity the user wants to buy/sell
    orderId: string;      // Unique identifier for this order
    filled: number;       // Amount of the order that has been executed/filled
    side: "buy" | "sell"; // Whether this is a buy order (bid) or sell order (ask)
    userId: string;       // ID of the user who placed this order
}

/**
 * Represents a trade execution (fill) between two orders
 * Created when a buy order matches with a sell order
 */
export interface Fill {
    price: string;        // Price at which the trade was executed
    qty: number;          // Quantity that was traded
    tradeId: number;      // Unique identifier for this trade
    otherUserId: string;  // User ID of the counterparty (market maker)
    markerOrderId: string;// Order ID of the market maker's order that was matched
}

/**
 * Orderbook class manages buy and sell orders for a single trading pair
 * Implements order matching algorithm and maintains market depth
 * 
 * Key Concepts:
 * - Bids: Buy orders (users wanting to purchase the asset)
 * - Asks: Sell orders (users wanting to sell the asset)  
 * - Matching: When bid price >= ask price, a trade can occur
 * - Market Maker: User whose order was already in the book (gets their price)
 * - Market Taker: User whose order triggers the match (pays the maker's price)
 */
export class Orderbook {
    bids: Order[];              // Array of all active buy orders
    asks: Order[];              // Array of all active sell orders
    baseAsset: string;          // The asset being traded (e.g., "TATA", "BTC")
    quoteAsset: string = BASE_CURRENCY; // The pricing currency (e.g., "INR", "USD")
    lastTradeId: number;        // Counter for generating unique trade IDs
    currentPrice: number;       // Last traded price (for reference)

    /**
     * Initializes a new Orderbook for a specific trading pair
     * @param baseAsset - The base asset being traded (e.g., "TATA", "BTC")
     * @param bids - Array of existing buy orders (from snapshot recovery)
     * @param asks - Array of existing sell orders (from snapshot recovery)
     * @param lastTradeId - Last trade ID used (for generating unique trade IDs)
     * @param currentPrice - Current market price of the asset
     */
    constructor(baseAsset: string, bids: Order[], asks: Order[], lastTradeId: number, currentPrice: number) {
        this.bids = bids;
        this.asks = asks;
        this.baseAsset = baseAsset;
        this.lastTradeId = lastTradeId || 0;
        this.currentPrice = currentPrice ||0;
    }

    /**
     * Returns the trading pair symbol in format "BASE_QUOTE"
     * Example: "TATA_INR" for TATA stock priced in Indian Rupees
     * @returns Trading pair ticker symbol
     */
    ticker() {
        return `${this.baseAsset}_${this.quoteAsset}`;
    }

    /**
     * Creates a snapshot of the current orderbook state for persistence
     * Used to save orderbook state to disk and recover after system restart
     * @returns Object containing all orderbook data needed for recovery
     */
    getSnapshot() {
        return {
            baseAsset: this.baseAsset,
            bids: this.bids,
            asks: this.asks,
            lastTradeId: this.lastTradeId,
            currentPrice: this.currentPrice
        }
    }

    /**
     * Main order processing method - adds a new order to the orderbook
     * 1. Attempts to match the order against existing opposite-side orders
     * 2. If partially filled, adds remaining quantity to the orderbook
     * 3. If fully filled, order is not added to the book
     * 
     * @param order - The order to be processed and potentially added
     * @returns Object containing:
     *   - executedQty: Amount of the order that was immediately filled
     *   - fills: Array of individual trade executions that occurred
     * 
     * TODO: Add self trade prevention to avoid users trading with themselves
     */
    //TODO: Add self trade prevention
    addOrder(order: Order): {
        executedQty: number,
        fills: Fill[]
    } {
        if (order.side === "buy") {
            const {executedQty, fills} = this.matchBid(order); 
            order.filled = executedQty;
            if (executedQty === order.quantity) {
                return {
                    executedQty,
                    fills
                }
            }
            this.bids.push(order);
            return {
                executedQty,
                fills
            }
        } else {
            const {executedQty, fills} = this.matchAsk(order);
            order.filled = executedQty;
            if (executedQty === order.quantity) {
                return {
                    executedQty,
                    fills
                }
            }
            this.asks.push(order);
            return {
                executedQty,
                fills
            }
        }
    }

    /**
     * Matches a buy order (bid) against existing sell orders (asks)
     * Algorithm:
     * 1. Iterates through all ask orders
     * 2. Finds asks where ask_price <= bid_price (favorable to buyer)
     * 3. Executes trades at the ask price (market maker gets their price)
     * 4. Continues until buy order is fully filled or no more matches
     * 5. Removes fully filled ask orders from the orderbook
     * 
     * @param order - The buy order to match
     * @returns Object containing array of fills and total executed quantity
     */
    matchBid(order: Order): {fills: Fill[], executedQty: number} {
        const fills: Fill[] = [];
        let executedQty = 0;

        for (let i = 0; i < this.asks.length; i++) {
            if (this.asks[i].price <= order.price && executedQty < order.quantity) {
                const filledQty = Math.min((order.quantity - executedQty), this.asks[i].quantity);
                executedQty += filledQty;
                this.asks[i].filled += filledQty;
                fills.push({
                    price: this.asks[i].price.toString(),
                    qty: filledQty,
                    tradeId: this.lastTradeId++,
                    otherUserId: this.asks[i].userId,
                    markerOrderId: this.asks[i].orderId
                });
            }
        }
        // Clean up fully filled ask orders by removing them from the orderbook
        for (let i = 0; i < this.asks.length; i++) {
            if (this.asks[i].filled === this.asks[i].quantity) {
                this.asks.splice(i, 1);
                i--; // Adjust index after removal
            }
        }
        return {
            fills,
            executedQty
        };
    }

    /**
     * Matches a sell order (ask) against existing buy orders (bids)
     * Algorithm:
     * 1. Iterates through all bid orders
     * 2. Finds bids where bid_price >= ask_price (favorable to seller)
     * 3. Executes trades at the bid price (market maker gets their price)
     * 4. Continues until sell order is fully filled or no more matches
     * 5. Removes fully filled bid orders from the orderbook
     * 
     * @param order - The sell order to match
     * @returns Object containing array of fills and total executed quantity
     */
    matchAsk(order: Order): {fills: Fill[], executedQty: number} {
        const fills: Fill[] = [];
        let executedQty = 0;
        
        for (let i = 0; i < this.bids.length; i++) {
            if (this.bids[i].price >= order.price && executedQty < order.quantity) {
                const amountRemaining = Math.min(order.quantity - executedQty, this.bids[i].quantity);
                executedQty += amountRemaining;
                this.bids[i].filled += amountRemaining;
                fills.push({
                    price: this.bids[i].price.toString(),
                    qty: amountRemaining,
                    tradeId: this.lastTradeId++,
                    otherUserId: this.bids[i].userId,
                    markerOrderId: this.bids[i].orderId
                });
            }
        }
        // Clean up fully filled bid orders by removing them from the orderbook
        for (let i = 0; i < this.bids.length; i++) {
            if (this.bids[i].filled === this.bids[i].quantity) {
                this.bids.splice(i, 1);
                i--; // Adjust index after removal
            }
        }
        return {
            fills,
            executedQty
        };
    }

    /**
     * Calculates the current market depth (order book) by aggregating orders at each price level
     * This shows the total quantity available at each price point for both bids and asks
     * 
     * Process:
     * 1. Groups all bid orders by price and sums quantities
     * 2. Groups all ask orders by price and sums quantities
     * 3. Returns formatted arrays of [price, total_quantity] pairs
     * 
     * @returns Object containing:
     *   - bids: Array of [price, quantity] for buy orders (highest to lowest price)
     *   - asks: Array of [price, quantity] for sell orders (lowest to highest price)
     * 
     * TODO: Performance optimization - compute this incrementally during order matches
     */
    //TODO: Can you make this faster? Can you compute this during order matches?
    getDepth() {
        const bids: [string, string][] = [];
        const asks: [string, string][] = [];

        const bidsObj: {[key: string]: number} = {};
        const asksObj: {[key: string]: number} = {};

        // Aggregate bid orders by price level
        for (let i = 0; i < this.bids.length; i++) {
            const order = this.bids[i];
            if (!bidsObj[order.price]) {
                bidsObj[order.price] = 0;
            }
            bidsObj[order.price] += order.quantity;
        }

        // Aggregate ask orders by price level
        for (let i = 0; i < this.asks.length; i++) {
            const order = this.asks[i];
            if (!asksObj[order.price]) {
                asksObj[order.price] = 0;
            }
            asksObj[order.price] += order.quantity;
        }

        // Convert bid aggregations to array format
        for (const price in bidsObj) {
            bids.push([price, bidsObj[price].toString()]);
        }

        // Convert ask aggregations to array format
        for (const price in asksObj) {
            asks.push([price, asksObj[price].toString()]);
        }

        return {
            bids,
            asks
        };
    }

    /**
     * Retrieves all open (unfilled) orders for a specific user
     * This includes both buy orders (bids) and sell orders (asks)
     * Used for displaying user's current active orders
     * 
     * @param userId - The ID of the user whose orders to retrieve
     * @returns Array of all open orders belonging to the user
     */
    getOpenOrders(userId: string): Order[] {
        const asks = this.asks.filter(x => x.userId === userId);
        const bids = this.bids.filter(x => x.userId === userId);
        return [...asks, ...bids];
    }

    /**
     * Cancels a buy order (bid) and removes it from the orderbook
     * This is called when a user wants to cancel their buy order
     * 
     * @param order - The buy order to cancel
     * @returns The price of the cancelled order (used for depth updates) or undefined if not found
     */
    cancelBid(order: Order) {
        const index = this.bids.findIndex(x => x.orderId === order.orderId);
        if (index !== -1) {
            const price = this.bids[index].price;
            this.bids.splice(index, 1);
            return price
        }
    }

    /**
     * Cancels a sell order (ask) and removes it from the orderbook  
     * This is called when a user wants to cancel their sell order
     * 
     * @param order - The sell order to cancel
     * @returns The price of the cancelled order (used for depth updates) or undefined if not found
     */
    cancelAsk(order: Order) {
        const index = this.asks.findIndex(x => x.orderId === order.orderId);
        if (index !== -1) {
            const price = this.asks[index].price;
            this.asks.splice(index, 1);
            return price
        }
    }

}
