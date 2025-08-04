# Trading Engine Documentation

## Overview

The Trading Engine is the core component of a stock exchange system. It manages order matching, balance tracking, and real-time market data distribution. The engine processes incoming orders, matches buyers with sellers, and maintains the state of all trading pairs.

## Architecture Overview

```
┌─────────────────┐    ┌──────────────────┐    ┌─────────────────┐
│   API Layer     │───▶│  Trading Engine  │───▶│  WebSocket WS   │
└─────────────────┘    └──────────────────┘    └─────────────────┘
                                │
                                ▼
                       ┌──────────────────┐
                       │   Redis Queue    │
                       └──────────────────┘
                                │
                                ▼
                       ┌──────────────────┐
                       │    Database      │
                       └──────────────────┘
```

## Core Components

### 1. Engine Class

The main orchestrator that:
- Manages multiple orderbooks (trading pairs)
- Handles user balances
- Processes incoming messages from API
- Coordinates with Redis for real-time updates
- Maintains system state through snapshots

### 2. Orderbook Class

Manages individual trading pairs:
- Maintains separate bid (buy) and ask (sell) order lists
- Executes order matching algorithm
- Calculates market depth
- Tracks trade history

## Key Data Structures

### Order Interface
```typescript
interface Order {
    price: number;        // Order price
    quantity: number;     // Order quantity
    orderId: string;      // Unique order identifier
    filled: number;       // Amount already filled
    side: "buy" | "sell"; // Order side
    userId: string;       // User who placed the order
}
```

### Fill Interface
```typescript
interface Fill {
    price: string;        // Execution price
    qty: number;          // Executed quantity
    tradeId: number;      // Unique trade ID
    otherUserId: string;  // Counterparty user ID
    markerOrderId: string;// Market maker's order ID 
}
```

### UserBalance Interface
```typescript
interface UserBalance {
    [asset: string]: {
        available: number;  // Available balance for trading
        locked: number;     // Locked balance in open orders
    }
}
```

## Message Types

### From API (fromApi.ts)

The engine processes these message types from the API layer:

1. **CREATE_ORDER**: Place a new buy/sell order
2. **CANCEL_ORDER**: Cancel an existing order
3. **ON_RAMP**: Add funds to user account
4. **GET_DEPTH**: Retrieve current market depth
5. **GET_OPEN_ORDERS**: Get user's open orders

### To API (toApi.ts)

The engine sends these responses back to the API:

1. **DEPTH**: Market depth data (bids/asks)
2. **ORDER_PLACED**: Confirmation of order placement
3. **ORDER_CANCELLED**: Confirmation of order cancellation
4. **OPEN_ORDERS**: List of user's open orders

### To WebSocket (toWs.ts)

Real-time updates sent to WebSocket clients:

1. **TickerUpdateMessage**: Price ticker updates
2. **DepthUpdateMessage**: Order book depth changes
3. **TradeAddedMessage**: New trade executions

## Core Processes

### 1. Order Processing Flow

```
Incoming Order → Validate Funds → Lock Funds → Match Order → Update Balances → Notify Systems
```

#### Detailed Steps:

1. **Receive Order**: Engine receives CREATE_ORDER message
2. **Validation**: Check if user has sufficient funds
3. **Fund Locking**: Lock required funds for the order
4. **Order Matching**: Find matching orders in orderbook
5. **Trade Execution**: Execute trades and update fills
6. **Balance Updates**: Update buyer/seller balances
7. **Database Updates**: Queue database updates via Redis
8. **WebSocket Notifications**: Broadcast real-time updates

### 2. Order Matching Algorithm

#### For Buy Orders (Bids):
1. Sort asks by price (lowest first)
2. Match against asks where ask_price ≤ bid_price
3. Execute trades at ask prices (market taker pays maker price)
4. Continue until order is fully filled or no more matches

#### For Sell Orders (Asks):
1. Sort bids by price (highest first)
2. Match against bids where bid_price ≥ ask_price
3. Execute trades at bid prices
4. Continue until order is fully filled or no more matches

### 3. Balance Management

#### Buy Order Balance Flow:
- **Before**: Lock quote asset (e.g., USD) = quantity × price
- **After Fill**: 
  - Unlock remaining quote asset
  - Credit base asset (e.g., BTC) to buyer
  - Credit quote asset to seller
  - Unlock seller's base asset

#### Sell Order Balance Flow:
- **Before**: Lock base asset = quantity
- **After Fill**:
  - Unlock remaining base asset
  - Credit quote asset to seller
  - Credit base asset to buyer
  - Unlock buyer's quote asset

### 4. Real-time Updates

The engine publishes real-time updates for:

#### Depth Updates:
- When orders are placed/cancelled
- When trades execute
- Sends updated bid/ask levels

#### Trade Updates:
- Every trade execution
- Includes price, quantity, and trade ID
- Indicates market maker/taker

## Key Methods Explained

### `process(message, clientId)`
Main message processor that routes different message types to appropriate handlers.

### `createOrder(market, price, quantity, side, userId)`
1. Finds the orderbook for the market
2. Validates and locks user funds
3. Creates order object with unique ID
4. Adds order to orderbook for matching
5. Updates balances based on fills
6. Sends notifications to database and WebSocket
7. Returns execution details

### `updateBalance(userId, baseAsset, quoteAsset, side, fills, executedQty)`
Updates user balances after trade execution:
- Handles both buy and sell sides
- Updates available and locked balances
- Manages base and quote asset transfers

### `checkAndLockFunds(baseAsset, quoteAsset, side, userId, asset, price, quantity)`
Validates sufficient funds and locks them:
- For buy orders: locks quote asset (price × quantity)
- For sell orders: locks base asset (quantity)
- Throws error if insufficient funds

### Orderbook Methods

#### `addOrder(order)`
Main order matching logic:
1. Determines if order is buy or sell
2. Calls appropriate matching function
3. Adds unfilled portion to orderbook
4. Returns fills and executed quantity

#### `matchBid(order)` / `matchAsk(order)`
Order matching algorithms:
- Iterates through opposite side orders
- Finds matching prices
- Executes trades at market maker prices
- Removes fully filled orders
- Returns fills and executed quantity

#### `getDepth()`
Calculates current market depth:
- Aggregates orders by price level
- Returns bid/ask arrays with [price, quantity]
- Used for market data feeds

## System Features

### 1. Persistence
- **Snapshots**: Periodic state saves to JSON file
- **Redis Queue**: Asynchronous database updates
- **Recovery**: Can restore from snapshot on restart

### 2. Real-time Communication
- **WebSocket Integration**: Live market data
- **Redis Pub/Sub**: Event broadcasting
- **Multi-client Support**: Concurrent user handling

### 3. Error Handling
- **Insufficient Funds**: Prevents over-trading
- **Invalid Orders**: Rejects malformed requests
- **System Recovery**: Graceful error responses

### 4. Performance Optimizations
- **In-memory Processing**: Fast order matching
- **Efficient Data Structures**: Arrays for orders
- **Batch Operations**: Grouped database updates

## Configuration

### Base Currency
```typescript
export const BASE_CURRENCY = "INR";
```
The quote currency for all trading pairs.

### Snapshot Interval
```typescript
setInterval(() => {
    this.saveSnapshot();
}, 1000 * 3); // Every 3 seconds
```

## Trading Pair Format

Trading pairs follow the format: `{BASE_ASSET}_{QUOTE_ASSET}`
- Example: `TATA_INR` (TATA stock priced in Indian Rupees)
- Base Asset: The asset being traded
- Quote Asset: The pricing currency

## Security Considerations

1. **Fund Locking**: Prevents double spending
2. **Order Validation**: Checks user permissions
3. **Balance Verification**: Ensures sufficient funds
4. **Transaction Integrity**: Atomic operations

## Performance Metrics

The engine tracks:
- Order processing latency
- Trade execution speed
- Memory usage (snapshots)
- Real-time update delivery

## Future Improvements

1. **Self-trade Prevention**: Prevent users from trading with themselves
2. **Decimal Precision**: Replace floats with decimal library
3. **Performance Optimization**: Faster depth calculation
4. **Advanced Order Types**: Stop-loss, limit orders with time conditions
5. **Risk Management**: Position limits, margin trading

## Example Usage Flow

1. User places buy order for 10 TATA at 100 INR
2. Engine locks 1000 INR from user's balance
3. Finds matching sell orders at ≤100 INR
4. Executes trades, updates balances
5. Broadcasts depth and trade updates
6. Queues database updates
7. Returns execution report to API

This engine forms the heart of the exchange, ensuring fair, fast, and reliable trade execution while maintaining real-time market data distribution.
