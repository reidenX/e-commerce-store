import redis from '../config/redis.js'
import stripe from '../config/stripe.js'
import AppError from '../errors/AppError.js'
import { safeAwait } from '../helpers/await.helper.js'
import prisma from '../lib/prisma.js'

const DOMAIN =
  process.env.SERVER_URL || process.env.CLIENT_URL || `http://localhost:${process.env.PORT || 4005}`

export const orderDB = {
  async createSession(userId, cartItems, orderId) {
    const line_items = cartItems.map((item) => ({
      price_data: {
        currency: 'usd',
        product_data: {
          name: item.product.name,
          images: [item.product.image],
        },
        unit_amount: item.product.price * 100, //converts to cents
      },
      quantity: item.quantity,
    }))

    return await stripe.checkout.sessions.create(
      {
        payment_method_types: ['card'],
        line_items,
        mode: 'payment',
        client_reference_id: userId,
        success_url: `${DOMAIN}/success?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${DOMAIN}/cart`,
        metadata: {
          orderId,
        },
        payment_intent_data: {
          metadata: {
            orderId,
            userId,
          },
        },
      },
      { idempotencyKey: `checkout-${orderId}-${Date.now()}` },
    )
  },
  createOrder(cartItems, calculatedAmount, userId) {
    //prevents PostgreSQL deadlocks
    const sortedItems = [...cartItems].sort((a, b) => a.productId.localeCompare(b.productId))

    return prisma.$transaction(async (tx) => {
      for (const item of sortedItems) {
        const updateResult = await tx.product.updateMany({
          where: {
            id: item.productId,
            stock: { gte: item.quantity },
          },
          data: {
            stock: { decrement: item.quantity },
          },
        })

        if (updateResult.count === 0) throw new AppError(`Item ${item.productId} is out of stock`)
      }

      await tx.order.create({
        data: {
          userId,
          totalAmount: calculatedAmount,
          orderItems: {
            create: cartItems.map((item) => ({
              productId: item.product.id,
              quantity: item.quantity,
              priceAtPurchase: item.product.price,
            })),
          },
        },
      })
    })
  },
  findCartItems(userId) {
    return prisma.cartItem.findMany({
      where: { userId },
      include: { product: true },
    })
  },
  constructWebHookEvent: (rawBody, signature) => {
    try {
      return stripe.webhooks.constructEvent(rawBody, signature, process.env.STRIPE_WEBHOOK_SECRET)
    } catch (err) {
      console.error(`❌ Webhook Signature Verification Failed:`, err.message)
      throw new AppError(`Webhook Error: ${err.message}`, 400)
    }
  },
  async fulfillPaidOrder(orderId, userId) {
    const wasFulfilled = await prisma.$transaction(async (tx) => {
      const updatedOrder = await tx.order.updateMany({
        where: { id: orderId, status: { not: 'paid' } },
        data: { status: 'paid' },
      })

      if (updatedOrder.count === 0) {
        console.log('⚠️ Order already fulfilled. Skipping safely.')
        return false
      }

      const order = await tx.order.findUniqueOrThrow({
        where: { id: orderId },
        include: { orderItems: true },
      })

      for (const item of order.orderItems) {
        await tx.product.update({
          where: { id: item.productId },
          data: { stock: { decrement: item.quantity } },
        })
      }

      await tx.cartItem.deleteMany({
        where: { userId },
      })

      console.log('✅ Database updated successfully.')
      return true
    })

    if (wasFulfilled) await safeAwait(redis.del(`cart_items:${userId}`))
  },
  updateStatus(orderId, userId, status) {
    const statuses = ['paid', 'failed', 'cancelled']

    return prisma.$transaction(async (tx) => {
      const updatedOrder = tx.order.updateMany({
        where: { id: orderId, status: { notIn: statuses } },
        data: { status },
      })

      if (updatedOrder.count === 0) {
        const orderStatusCheck = await tx.findUnique({ where: { id: orderId } })

        if (orderStatusCheck && statuses.includes(orderStatusCheck.status)) {
          throw new AppError(`❌ Order with id of ${orderId} is already ${orderStatusCheck.status}`)
        }

        throw new AppError(`❌ Order with id of ${orderId} not found`)
      }

      await tx.cartItem.deleteMany({
        where: { userId },
      })

      await safeAwait(redis.del(`cart_items:${userId}`))

      console.log('✅ Database updated successfully.')
      return true
    })
  },
}
