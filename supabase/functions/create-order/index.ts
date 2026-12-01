import { createClient } from 'npm:@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers':
    'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
);

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });

const clean = (value: unknown, max = 500) =>
  String(value ?? '')
    .trim()
    .slice(0, max);

const sha256 = async (value: string) => {
  const data = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest('SHA-256', data);

  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
};

const normalizeMetaValue = (value: unknown) =>
  String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');

// --------------------------------------------------
// WEB3FORMS EMAIL NOTIFICATION
// --------------------------------------------------

const sendWeb3Forms = async (
  subject: string,
  message: string,
  email?: string,
) => {
  const accessKey = Deno.env.get('WEB3FORMS_ACCESS_KEY');

  if (!accessKey) {
    throw new Error('WEB3FORMS_ACCESS_KEY is not configured.');
  }

  const body = new FormData();

  body.append('access_key', accessKey);
  body.append('subject', subject);
  body.append('from_name', 'SAJ Associates Website');
  body.append('message', message);

  if (email) body.append('email', email);

  const response = await fetch('https://api.web3forms.com/submit', {
    method: 'POST',
    body,
  });

  const result = await response.json().catch(() => ({}));

  if (!response.ok || !result?.success) {
    throw new Error(result?.message || 'Web3Forms email notification failed.');
  }
};

// --------------------------------------------------
// ORDER EMAIL FORMAT
// --------------------------------------------------

const formatOrderMessage = (order: any) => {
  const itemLines = (order.items || [])
    .map(
      (item: any) =>
        `• ${item.name}\n` +
        `Qty: ${item.quantity}\n` +
        `Unit Price: Rs. ${Number(item.unitPrice).toLocaleString()}\n` +
        `Line Total: Rs. ${Number(item.lineTotal).toLocaleString()}`,
    )
    .join('\n\n');

  return `NEW ORDER

Order Number: ${order.order_number}
Payment: ${
    order.payment_method === 'online'
      ? 'ONLINE CARD PAYMENT'
      : 'CASH ON DELIVERY'
  }
Payment Status: ${order.payment_status}

${itemLines}

Subtotal: Rs. ${Number(order.subtotal).toLocaleString()}
Delivery: Rs. ${Number(order.delivery_fee).toLocaleString()}
Total: Rs. ${Number(order.total_amount).toLocaleString()}

Customer:
${order.customer_name}
Phone: ${order.customer_phone}
Email: ${order.customer_email}

Delivery Address:
${order.address}
${order.city}${order.province ? `, ${order.province}` : ''}${order.postal_code ? ` ${order.postal_code}` : ''}${order.delivery_note ? `\n\nDelivery Note: ${order.delivery_note}` : ''}`;
};

// --------------------------------------------------
// COD META CONVERSIONS API PURCHASE
// --------------------------------------------------

const sendCodMetaPurchase = async (
  request: Request,
  order: any,
  eventId: string,
): Promise<void> => {
  const pixelId = Deno.env.get('META_PIXEL_ID');
  const accessToken = Deno.env.get('META_ACCESS_TOKEN');

  if (!pixelId || !accessToken) {
    console.warn('COD Meta Purchase credentials are missing.');
    return;
  }

  if (
    order.payment_method !== 'cod' ||
    order.payment_status !== 'cod_pending' ||
    order.meta_purchase_sent_at
  ) {
    return;
  }

  const now = new Date().toISOString();

  // Recover abandoned claims after 10 minutes.
  const staleTime = new Date(Date.now() - 10 * 60 * 1000).toISOString();

  // Atomic claim: only one request can process this COD event.
  const { data: claimedOrder, error: claimError } = await supabase
    .from('orders')
    .update({
      meta_purchase_claimed_at: now,
    })
    .eq('id', order.id)
    .eq('payment_method', 'cod')
    .eq('payment_status', 'cod_pending')
    .is('meta_purchase_sent_at', null)
    .or(
      `meta_purchase_claimed_at.is.null,meta_purchase_claimed_at.lt.${staleTime}`,
    )
    .select('id')
    .maybeSingle();

  if (claimError) {
    console.error('COD Meta Purchase claim failed:', claimError);
    return;
  }

  if (!claimedOrder) {
    console.log(
      'COD Meta Purchase already sent or currently processing:',
      eventId,
    );
    return;
  }

  try {
    const nameParts = String(order.customer_name || '')
      .trim()
      .split(/\s+/);

    const firstName = normalizeMetaValue(nameParts.shift() || '');
    const lastName = normalizeMetaValue(nameParts.join(' '));
    const email = normalizeMetaValue(order.customer_email);

    const rawPhone = String(order.customer_phone || '').replace(/\D/g, '');

    const phone = rawPhone.startsWith('0')
      ? `94${rawPhone.slice(1)}`
      : rawPhone.startsWith('7')
        ? `94${rawPhone}`
        : rawPhone;

    const ip =
      request.headers.get('cf-connecting-ip') ||
      request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
      '';

    const userAgent = request.headers.get('user-agent') || '';

    const userData: Record<string, unknown> = {};

    if (email) userData.em = [await sha256(email)];
    if (phone) userData.ph = [await sha256(phone)];
    if (firstName) userData.fn = [await sha256(firstName)];
    if (lastName) userData.ln = [await sha256(lastName)];

    if (ip) userData.client_ip_address = ip;
    if (userAgent) userData.client_user_agent = userAgent;

    const contents = (order.items || []).map((item: any) => ({
      id: String(item.id || ''),
      quantity: Number(item.quantity || 0),
      item_price: Number(item.unitPrice || 0),
    }));

    const apiVersion = Deno.env.get('META_API_VERSION') || 'v25.0';
    const testEventCode = Deno.env.get('META_TEST_EVENT_CODE');

    const siteUrl = (
      Deno.env.get('PUBLIC_SITE_URL') || 'https://www.saja.lk'
    ).replace(/\/$/, '');

    const event = {
      event_name: 'Purchase',
      event_time: Math.floor(Date.now() / 1000),
      event_id: eventId,
      action_source: 'website',
      event_source_url: new URL('/checkout', siteUrl).toString(),
      user_data: userData,
      custom_data: {
        currency: 'LKR',
        value: Number(order.total_amount),
        content_type: 'product',
        content_ids: contents.map((item: any) => item.id),
        contents,
        order_id: String(order.order_number || order.id),
      },
    };

    const payload: Record<string, unknown> = {
      data: [event],
    };

    if (testEventCode) {
      payload.test_event_code = testEventCode;
    }

    const response = await fetch(
      `https://graph.facebook.com/${apiVersion}/${pixelId}/events?access_token=${encodeURIComponent(accessToken)}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      },
    );

    const result = await response.json().catch(() => ({}));

    if (!response.ok || Number(result?.events_received ?? 0) < 1) {
      throw new Error(
        result?.error?.message || 'Meta did not accept the Purchase event.',
      );
    }

    console.log('COD Meta Purchase accepted:', {
      eventId,
      eventsReceived: result.events_received,
    });

    // Permanently mark successful Meta submission.
    const { data: markedOrder, error: markError } = await supabase
      .from('orders')
      .update({
        meta_purchase_sent_at: new Date().toISOString(),
      })
      .eq('id', order.id)
      .eq('meta_purchase_claimed_at', now)
      .is('meta_purchase_sent_at', null)
      .select('id')
      .maybeSingle();

    if (markError || !markedOrder) {
      console.error(
        'Meta accepted COD Purchase, but success marker could not be saved:',
        markError,
      );
    } else {
      console.log('COD Meta Purchase permanently marked:', eventId);
    }
  } catch (error) {
    console.error('COD Meta Purchase failed:', error);

    // Release claim to allow a later retry.
    const { error: releaseError } = await supabase
      .from('orders')
      .update({
        meta_purchase_claimed_at: null,
      })
      .eq('id', order.id)
      .eq('meta_purchase_claimed_at', now)
      .is('meta_purchase_sent_at', null);

    if (releaseError) {
      console.error('Failed to release COD Meta Purchase claim:', releaseError);
    }
  }
};

// --------------------------------------------------
// MAIN CREATE ORDER FUNCTION
// --------------------------------------------------

Deno.serve(async (request) => {
  if (request.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  if (request.method !== 'POST') {
    return json({ error: 'Method not allowed.' }, 405);
  }

  try {
    const body = await request.json();

    const paymentMethod = body?.paymentMethod === 'online' ? 'online' : 'cod';

    const customer = body?.customer || {};
    const rawItems = Array.isArray(body?.items) ? body.items : [];

    if (!rawItems.length || rawItems.length > 30) {
      return json({ error: 'Your cart is empty or too large.' }, 400);
    }

    const firstName = clean(customer.firstName, 80);
    const lastName = clean(customer.lastName, 80);
    const email = clean(customer.email, 160).toLowerCase();
    const phone = clean(customer.phone, 40);
    const address = clean(customer.address, 500);
    const city = clean(customer.city, 100);

    // Customer district is used for the delivery calculation.
    const province = clean(customer.district || customer.province, 100);

    const postalCode = clean(customer.postalCode, 30);
    const deliveryNote = clean(customer.deliveryNote, 500);

    if (
      !firstName ||
      !lastName ||
      !email ||
      !phone ||
      !address ||
      !city ||
      !province ||
      !postalCode
    ) {
      return json(
        {
          error: 'Please complete all required customer and delivery fields.',
        },
        400,
      );
    }

    if (!/^\S+@\S+\.\S+$/.test(email)) {
      return json({ error: 'Please enter a valid email address.' }, 400);
    }

    if (!/^\d{5}$/.test(postalCode)) {
      return json({ error: 'Please enter a valid 5-digit postal code.' }, 400);
    }

    // --------------------------------------------------
    // SERVER-SIDE DELIVERY FEE
    // Never trust browser-submitted shippingCost.
    // --------------------------------------------------

    const normalizedDistrict = province
      .toLowerCase()
      .replace(/\s+/g, ' ')
      .trim();

    const shippingCost =
      normalizedDistrict === 'colombo' ||
      normalizedDistrict === 'colombo district'
        ? 400
        : 500;

    // --------------------------------------------------
    // VALIDATE CART
    // --------------------------------------------------

    const normalizedItems = rawItems.map((item: any) => ({
      id: clean(item?.id, 100),
      quantity: Math.floor(Number(item?.quantity)),
    }));

    if (
      normalizedItems.some(
        (item: any) =>
          !item.id ||
          !Number.isInteger(item.quantity) ||
          item.quantity < 1 ||
          item.quantity > 99,
      )
    ) {
      return json({ error: 'Invalid cart quantity.' }, 400);
    }

    const ids = [...new Set(normalizedItems.map((item: any) => item.id))];

    // Always obtain prices from Supabase.
    const { data: products, error: productsError } = await supabase
      .from('products')
      .select('id,name,price,active')
      .in('id', ids)
      .eq('active', true);

    if (productsError) throw productsError;

    if (!products || products.length !== ids.length) {
      return json({ error: 'One or more products are unavailable.' }, 400);
    }

    const productMap = new Map(
      products.map((product: any) => [product.id, product]),
    );

    const orderItems = normalizedItems.map((item: any) => {
      const product: any = productMap.get(item.id);
      const unitPrice = Number(product.price);

      if (!Number.isFinite(unitPrice) || unitPrice < 0) {
        throw new Error(`Invalid database price for product ${item.id}.`);
      }

      return {
        id: product.id,
        name: product.name,
        quantity: item.quantity,
        unitPrice,
        lineTotal: unitPrice * item.quantity,
      };
    });

    const subtotal = orderItems.reduce(
      (sum: number, item: any) => sum + item.lineTotal,
      0,
    );

    const total = subtotal + shippingCost;

    const orderNumber = `SAJ-${Date.now()}-${crypto
      .randomUUID()
      .slice(0, 6)
      .toUpperCase()}`;

    const merchantRID = `SAJ-${crypto.randomUUID()}`;
    const customerName = `${firstName} ${lastName}`;

    const initialStatus = paymentMethod === 'cod' ? 'cod_pending' : 'pending';

    // --------------------------------------------------
    // INSERT ORDER
    // --------------------------------------------------

    const { data: insertedOrder, error: insertError } = await supabase
      .from('orders')
      .insert({
        order_number: orderNumber,
        customer_name: customerName,
        customer_phone: phone,
        customer_email: email,
        address,
        city,
        province,
        postal_code: postalCode,
        delivery_note: deliveryNote,
        items: orderItems,
        subtotal,
        delivery_fee: shippingCost,
        total_amount: total,
        payment_method: paymentMethod,
        payment_status: initialStatus,
        marx_merchant_rid: merchantRID,
      })
      .select('*')
      .single();

    if (insertError) throw insertError;

    // --------------------------------------------------
    // CASH ON DELIVERY
    // --------------------------------------------------

    if (paymentMethod === 'cod') {
      try {
        await sendWeb3Forms(
          `New COD Order - ${orderNumber}`,
          formatOrderMessage(insertedOrder),
          email,
        );

        await supabase
          .from('orders')
          .update({
            email_sent_at: new Date().toISOString(),
          })
          .eq('id', insertedOrder.id);
      } catch (emailError) {
        console.error('COD email notification failed:', emailError);
      }

      const eventId = `saj_purchase_${insertedOrder.id}`;

      // Meta Purchase failure never invalidates a COD order.
      await sendCodMetaPurchase(request, insertedOrder, eventId);

      return json({
        success: true,
        orderNumber: insertedOrder.order_number,
        orderId: String(insertedOrder.order_number),
        value: Number(insertedOrder.total_amount),
        eventId,
        message: 'Order placed successfully.',
      });
    }

    // --------------------------------------------------
    // MARXPAY ONLINE PAYMENT
    // --------------------------------------------------

    const marxApiKey = Deno.env.get('MARX_API_KEY');

    // PRODUCTION MARXPAY ENDPOINT
    const marxBaseUrl = (
      Deno.env.get('MARX_BASE_URL') ||
      'https://payment.v4.api.marx.lk/api/v4/ipg/orders'
    ).replace(/\/$/, '');

    const siteUrl = (
      Deno.env.get('PUBLIC_SITE_URL') || 'https://www.saja.lk'
    ).replace(/\/$/, '');

    if (!marxApiKey) {
      await supabase
        .from('orders')
        .update({ payment_status: 'failed' })
        .eq('id', insertedOrder.id);

      return json({ error: 'Online payment is not configured yet.' }, 500);
    }

    // --------------------------------------------------
    // NORMALIZE SRI LANKAN MOBILE NUMBER
    // --------------------------------------------------

    const mobileInput = phone.replace(/[\s()-]/g, '');

    let customerMobile: string;

    if (/^07\d{8}$/.test(mobileInput)) {
      customerMobile = `+94${mobileInput.slice(1)}`;
    } else if (/^\+947\d{8}$/.test(mobileInput)) {
      customerMobile = mobileInput;
    } else if (/^947\d{8}$/.test(mobileInput)) {
      customerMobile = `+${mobileInput}`;
    } else if (/^7\d{8}$/.test(mobileInput)) {
      customerMobile = `+94${mobileInput}`;
    } else {
      await supabase
        .from('orders')
        .update({ payment_status: 'failed' })
        .eq('id', insertedOrder.id);

      return json(
        {
          error: 'Please enter a valid Sri Lankan mobile number.',
        },
        400,
      );
    }

    // --------------------------------------------------
    // MARXPAY CREATE PAYMENT REQUEST
    // --------------------------------------------------

    const marxPayload = {
      merchantRID,
      amount: total,
      validTimeLimit: 2,
      returnUrl: `${siteUrl}/payment-result`,
      customerMail: email,
      customerMobile,
      orderSummary: `SAJ Associates Order ${orderNumber}`.slice(0, 250),
      customerReference: orderNumber,
      paymentMethod: 'OTHER',
    };

    const marxResponse = await fetch(marxBaseUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'merchant-api-key': marxApiKey,
      },
      body: JSON.stringify(marxPayload),
    });

    const marxResult = await marxResponse.json().catch(() => ({}));

    if (
      !marxResponse.ok ||
      marxResult?.status !== 0 ||
      !marxResult?.data?.payUrl ||
      !marxResult?.data?.trId
    ) {
      await supabase
        .from('orders')
        .update({
          payment_status: 'failed',
          marx_response: marxResult,
        })
        .eq('id', insertedOrder.id);

      console.error('Marx create order failed:', {
        httpStatus: marxResponse.status,
        response: marxResult,
      });

      return json(
        {
          error: marxResult?.message || 'Unable to start the secure payment.',
        },
        502,
      );
    }

    // MarxPay transaction IDs may be UUID strings.
    const marxTrId = String(marxResult.data.trId).trim();

    const returnedRID = String(marxResult.data.merchantRID || '').trim();

    if (!marxTrId || returnedRID !== merchantRID) {
      await supabase
        .from('orders')
        .update({
          payment_status: 'failed',
          marx_response: marxResult,
        })
        .eq('id', insertedOrder.id);

      console.error('Invalid MarxPay transaction reference:', {
        hasTransactionId: Boolean(marxTrId),
        merchantRIDMatches: returnedRID === merchantRID,
      });

      return json(
        {
          error:
            'The payment gateway returned an invalid transaction reference.',
        },
        502,
      );
    }

    // Save transaction ID as text.
    const { error: updateError } = await supabase
      .from('orders')
      .update({
        marx_transaction_id: marxTrId,
        marx_response: marxResult,
      })
      .eq('id', insertedOrder.id);

    if (updateError) {
      console.error('Failed to save MarxPay transaction details:', updateError);

      return json(
        {
          error:
            'The payment was initialized, but we could not save its transaction details. Please contact support before retrying.',
        },
        500,
      );
    }

    return json({
      success: true,
      orderNumber,
      payUrl: marxResult.data.payUrl,
    });
  } catch (error) {
    console.error('Create order error:', error);

    return json(
      {
        error:
          error instanceof Error ? error.message : 'Unable to create order.',
      },
      500,
    );
  }
});
