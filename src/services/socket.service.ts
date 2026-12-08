import { Server as HttpServer } from 'node:http'
import { Server, Socket } from 'socket.io'
import { config } from '../config/env.js'
import { isAllowedResellerOrigin } from '../app.js'
import { verifyToken } from '../utils/jwt.js'

let io: Server | null = null

export interface AuthenticatedSocket extends Socket {
  merchantId?: string
  merchantEmail?: string
  role?: string
}

export function initSocket(httpServer: HttpServer): Server {
  const allowedOrigins = [
    'https://pgxgateway.com',
    'https://www.pgxgateway.com',
    'http://localhost:5173',
    'http://127.0.0.1:5173',
    'http://localhost:5001',
    'http://localhost:5000',
  ]

  io = new Server(httpServer, {
    cors: {
      origin: (origin, callback) => {
        if (!origin || config.corsOrigin === '*') {
          return callback(null, true)
        }
        const configured = config.corsOrigin.split(',').map((o) => o.trim())
        const allAllowed = [...allowedOrigins, ...configured]
        if (allAllowed.includes(origin)) {
          return callback(null, true)
        }
        isAllowedResellerOrigin(origin)
          .then((allowed) => callback(null, allowed))
          .catch(() => callback(null, false))
      },
      methods: ['GET', 'POST', 'PATCH', 'DELETE'],
      credentials: true,
    },
    pingTimeout: 60000,
  })

  // Socket.IO JWT Authentication Middleware
  io.use((socket: AuthenticatedSocket, next) => {
    const token =
      socket.handshake.auth?.token ||
      socket.handshake.headers?.authorization?.replace('Bearer ', '') ||
      (socket.handshake.query?.token as string | undefined)

    if (token) {
      try {
        const decoded = verifyToken(token)
        socket.merchantId = decoded.id
        socket.merchantEmail = decoded.email
        socket.role = decoded.role || 'merchant'
      } catch {
        console.warn(`[WebSocket] Invalid token from client ${socket.id}, proceeding as guest.`)
      }
    }

    next()
  })

  io.on('connection', (socket: AuthenticatedSocket) => {
    const isAdminOrSuperAdmin =
      socket.role === 'admin' || socket.role === 'super_admin' || socket.merchantId === 'admin_root'
    if (isAdminOrSuperAdmin) {
      socket.join('admin:desk')
      console.log(`[WebSocket] Admin authenticated: ${socket.merchantEmail} joined room admin:desk`)
    } else if (socket.merchantId) {
      const room = `merchant:${socket.merchantId}`
      socket.join(room)
      console.log(`[WebSocket] Merchant authenticated: ${socket.merchantEmail} joined ${room}`)
    } else {
      console.log(`[WebSocket] Guest client connected: ${socket.id}`)
    }

    // Explicit room join request (for fallback or admin login switch)
    socket.on('join:room', (room: string) => {
      if (room === 'admin:desk' && !isAdminOrSuperAdmin) {
        // Prevent unauthorized join
        return
      }
      socket.join(room)
      console.log(`[WebSocket] Socket ${socket.id} joined ${room}`)
    })

    // Real-time typing indicators
    socket.on('typing:start', (data: { merchantId?: string; isStaff?: boolean }) => {
      if (data.isStaff && data.merchantId) {
        socket.to(`merchant:${data.merchantId}`).emit('typing:status', {
          sender: 'Underwriting Desk',
          isTyping: true,
        })
      } else if (socket.merchantId) {
        socket.to('admin:desk').emit('typing:status', {
          merchantId: socket.merchantId,
          merchantEmail: socket.merchantEmail,
          isTyping: true,
        })
      }
    })

    socket.on('typing:stop', (data: { merchantId?: string; isStaff?: boolean }) => {
      if (data.isStaff && data.merchantId) {
        socket.to(`merchant:${data.merchantId}`).emit('typing:status', {
          sender: 'Underwriting Desk',
          isTyping: false,
        })
      } else if (socket.merchantId) {
        socket.to('admin:desk').emit('typing:status', {
          merchantId: socket.merchantId,
          merchantEmail: socket.merchantEmail,
          isTyping: false,
        })
      }
    })

    // Ping / Pong test
    socket.on('ping', () => {
      socket.emit('pong', { timestamp: new Date().toISOString() })
    })

    socket.on('disconnect', (reason) => {
      console.log(`[WebSocket] Client disconnected: ${socket.id} (${reason})`)
    })
  })

  console.log('[WebSocket] Socket.IO server initialized with real-time messaging.')
  return io
}

export function getIO(): Server {
  if (!io) {
    throw new Error('Socket.IO has not been initialized. Call initSocket first.')
  }
  return io
}

export function isRoomConnected(room: string): boolean {
  if (!io) return false
  return (io.sockets.adapter.rooms.get(room)?.size ?? 0) > 0
}

// Real-time helper: Emit event to a specific merchant's private room
export function emitToMerchant<T = unknown>(merchantId: string, event: string, data: T): void {
  if (!io) return
  io.to(`merchant:${merchantId}`).emit(event, data)
}

// Real-time helper: Emit event to all administrators in the admin:desk room
export function emitToAdmins<T = unknown>(event: string, data: T): void {
  if (!io) return
  io.to('admin:desk').emit(event, data)
}

// Real-time helper: Emit event to a specific reseller's room (and admin desk)
export function emitToReseller<T = unknown>(resellerId: string, event: string, data: T): void {
  if (!io) return
  io.to(`reseller:${resellerId}`).emit(event, data)
  io.to('admin:desk').emit(event, data)
}

// Real-time helper: Broadcast event to all connected clients
export function broadcast<T = unknown>(event: string, data: T): void {
  if (!io) return
  io.emit(event, data)
}

// Predefined WebSocket Event constants
export const WS_EVENTS = {
  APPLICATION_UPDATED: 'application:updated',
  OFFER_UPDATED: 'offer:updated',
  NEW_NOTIFICATION: 'notification:new',
  NEW_MESSAGE: 'message:new',
  MESSAGE_DELIVERED: 'message:delivered',
  MESSAGE_READ: 'message:read',
  MESSAGE_LABELS_UPDATED: 'message:labels',
  TRANSACTION_STATUS: 'transaction:status',
  TRANSACTION_NEW: 'transaction:new',
  PLATFORM_TRANSACTION_NEW: 'transaction:platform_new',
  MERCHANT_CREDIT: 'transaction:credit',
  SETUP_STATUS_UPDATED: 'setup:updated',
  SETUP_MESSAGE: 'setup:message',
  PAYMENT_RECEIVED: 'payment:received',
  DOCUMENT_UPLOADED: 'document:uploaded',
} as const
