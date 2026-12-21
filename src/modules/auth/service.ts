import { eq } from 'drizzle-orm';
import { getDb, getSqlState } from '../../infra/db.js';
import { Errors } from '../../infra/errors.js';
import { restaurants, riders, users, type UserRole } from '../../db/schema.js';
import { signAccessToken } from './jwt.js';
import { hashPassword, verifyPassword } from './password.js';
import type { LoginRequest, RegisterRequest } from './schemas.js';

function zoneIdForCoords(lat: number, lng: number): string {
  return `z_${lat.toFixed(2)}_${lng.toFixed(2)}`;
}

export async function registerUser(input: RegisterRequest) {
  const db = getDb();
  const normalizedEmail = input.email.trim().toLowerCase();
  const passwordHash = hashPassword(input.password);

  try {
    return await db.transaction(async (tx) => {
      const [created] = await tx
        .insert(users)
        .values({
          email: normalizedEmail,
          passwordHash,
          name: input.name.trim(),
          role: input.role,
          defaultLat: input.lat ?? null,
          defaultLng: input.lng ?? null,
        })
        .returning();

      if (!created) {
        throw Errors.conflict('USER_CREATE_FAILED', 'Could not create user');
      }

      let riderId: string | undefined;
      let restaurantIds: string[] | undefined;

      if (input.role === 'rider') {
        const [rider] = await tx
          .insert(riders)
          .values({
            userId: created.id,
            capacity: input.rider_capacity ?? 2,
          })
          .returning();
        riderId = rider?.id;
      }

      if (input.role === 'restaurant') {
        const lat = input.lat ?? 28.6139;
        const lng = input.lng ?? 77.209;
        const [restaurant] = await tx
          .insert(restaurants)
          .values({
            ownerUserId: created.id,
            name: input.restaurant_name?.trim() || `${created.name} Kitchen`,
            lat,
            lng,
            zoneId: zoneIdForCoords(lat, lng),
          })
          .returning();
        if (restaurant) restaurantIds = [restaurant.id];
      }

      const token = await signAccessToken({
        actorId: created.id,
        role: created.role,
        riderId,
        restaurantIds,
      });

      return {
        token,
        user: {
          id: created.id,
          role: created.role,
          email: created.email,
          name: created.name,
          ...(riderId ? { rider_id: riderId } : {}),
          ...(restaurantIds ? { restaurant_ids: restaurantIds } : {}),
        },
      };
    });
  } catch (err) {
    if (getSqlState(err) === '23505') {
      throw Errors.conflict('EMAIL_ALREADY_EXISTS', 'An account with this email already exists');
    }
    throw err;
  }
}

export async function loginUser(input: LoginRequest) {
  const db = getDb();
  const normalizedEmail = input.email.trim().toLowerCase();

  const [user] = await db
    .select()
    .from(users)
    .where(eq(users.email, normalizedEmail))
    .limit(1);

  if (!user || !user.passwordHash || !verifyPassword(input.password, user.passwordHash)) {
    throw Errors.unauthorized('INVALID_CREDENTIALS', 'Invalid email or password');
  }

  let riderId: string | undefined;
  let restaurantIds: string[] | undefined;

  if (user.role === 'rider') {
    const [rider] = await db
      .select({ id: riders.id })
      .from(riders)
      .where(eq(riders.userId, user.id))
      .limit(1);
    riderId = rider?.id;
  } else if (user.role === 'restaurant') {
    const owned = await db
      .select({ id: restaurants.id })
      .from(restaurants)
      .where(eq(restaurants.ownerUserId, user.id));
    restaurantIds = owned.map((r) => r.id);
  }

  const token = await signAccessToken({
    actorId: user.id,
    role: user.role as UserRole,
    riderId,
    restaurantIds,
  });

  return {
    token,
    user: {
      id: user.id,
      role: user.role,
      email: user.email,
      name: user.name,
      ...(riderId ? { rider_id: riderId } : {}),
      ...(restaurantIds ? { restaurant_ids: restaurantIds } : {}),
    },
  };
}
