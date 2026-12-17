import { logger } from "../lib/logger.js";
// Route registrations extracted from the original server entry point.
// Keep route behavior and registration order unchanged.
export function registerSystem(app, context) {
  const {
  ADMIN_ONLY_PERMISSION_CODES,
  PasswordTokenType,
  Role,
  allow,
  anyPermission,
  audit,
  auth,
  bcrypt,
  changedFields,
  clientIp,
  crypto,
  effectivePermissions,
  fail,
  fs,
  hasAllowedFileSignature,
  hasPermission,
  hashToken,
  loginAttemptLimiter,
  normalizeEmail,
  normalizeNepalPhone,
  notify,
  num,
  passwordHash,
  permission,
  permissionState,
  prisma,
  randomToken,
  safeUser,
  security,
  sendSecurityEmail,
  sign,
  upload,
  validateEmail,
  validateNepalPan
  } = context;

app.get("/api/health", (_, res) =>
  res.json({
    ok: true,
    service: "PayrollPro API",
    time: new Date().toISOString(),
  }),
);

app.get("/api/setup/status", async (_req, res) => {
  try {
    const users = await prisma.user.count();

    res.json({
      initialized: users > 0,
    });
  } catch {
    fail(res, 500, "Could not read setup status");
  }
});

app.post("/api/setup", async (req, res) => {
  try {
    if (await prisma.user.count()) {
      return fail(res, 409, "System is already initialized");
    }

    const {
      email,
      password,
      companyName,
      legalName,
      address,
      phone,
      website,
      pan,
      vat,
      registrationNumber,
    } = req.body;

    const emailCheck = validateEmail(email);
    if (!emailCheck.valid) return fail(res, 400, emailCheck.message);
    if (!email || !password || password.length < 12 || !companyName) {
      return fail(
        res,
        400,
        "Company name, valid email and a password of at least 12 characters are required",
      );
    }

    const hash = await passwordHash(password);

    const result = await prisma.$transaction(async (tx) => {
      const admin = await tx.user.create({
        data: {
          email: normalizeEmail(email),
          passwordHash: hash,
          role: Role.ADMIN,
          isActive: true,
          activatedAt: new Date(),
        },
      });

      await tx.companyProfile.upsert({
        where: {
          id: 1,
        },
        update: {
          companyName,
          legalName,
          address,
          phone,
          website,
          pan,
          vat,
          registrationNumber,
        },
        create: {
          id: 1,
          companyName,
          legalName,
          address,
          phone,
          website,
          pan,
          vat,
          registrationNumber,
        },
      });

      await tx.accountLimit.upsert({
        where: {
          id: 1,
        },
        update: {},
        create: {
          id: 1,
          maxAdmins: 3,
          maxHr: 10,
          maxPayrollManagers: 5,
        },
      });

      return admin;
    });

    await audit(req, "SYSTEM_INITIALIZED", "SYSTEM", result.id, {
      companyName,
    });

    res.status(201).json({
      message: "PayrollPro initialized successfully",
      adminId: result.id,
    });
  } catch (e) {
    logger.error(e);

    fail(
      res,
      400,
      e.code === "P2002"
        ? "Email already exists"
        : "Could not initialize PayrollPro",
    );
  }
});

app.get("/api/company", auth, async (_req, res) => {
  const c = await prisma.companyProfile.findUnique({
    where: {
      id: 1,
    },
  });

  res.json(c || {});
});

app.patch("/api/company", auth, anyPermission("COMPANY_SETTINGS_MANAGE", "PAYROLL_CONFIG_MANAGE"), async (req, res) => {
  try {
    const allowed = [
      "companyName",
      "legalName",
      "logoUrl",
      "address",
      "phone",
      "email",
      "website",
      "pan",
      "vat",
      "registrationNumber",
      "currency",
      "timezone",
      "fiscalYear",
      "taxYearStartMonth",
      "statutoryReviewCycleMonths",
      "salaryBasis",
      "payFrequency",
      "enableOvertime",
      "enableIncomeTax",
      "enableSSF",
      "enableEPF",
      "enableOtherDeductions",
      "enableOtherEmployerContributions",
      "payslipFooter",
      "payslipSignature",
    ];

    const data = {};
    const serviceFlags = ["salaryBasis", "payFrequency", "enableOvertime", "enableIncomeTax", "enableSSF", "enableEPF", "enableOtherDeductions", "enableOtherEmployerContributions", "statutoryReviewCycleMonths"];
    const canManageCompanyProfile = await hasPermission(req.user.id, req.user.role, "COMPANY_SETTINGS_MANAGE");
    if (!canManageCompanyProfile && Object.keys(req.body).some((key) => !serviceFlags.includes(key))) return fail(res, 403, "Payroll configuration permission only allows payroll service switches; company profile details require company-settings permission");

    for (const k of allowed) {
      if (req.body[k] !== undefined) data[k] = req.body[k] === null ? "" : req.body[k];
    }
    if (data.email !== undefined && data.email !== "") { const check = validateEmail(data.email); if (!check.valid) return fail(res, 400, check.message); data.email = check.value; }
    if (data.phone !== undefined && data.phone !== "") { const normalized = normalizeNepalPhone(data.phone); if (!normalized) return fail(res, 400, "Enter a valid Nepal mobile number, e.g. 98XXXXXXXX or +97798XXXXXXXX."); data.phone = normalized; }
    if (data.pan !== undefined && data.pan !== "" && !validateNepalPan(data.pan)) return fail(res, 400, "Nepal PAN must contain exactly 9 digits.");
    if (data.vat !== undefined && data.vat !== "" && !validateNepalPan(data.vat)) return fail(res, 400, "VAT/PAN registration number must contain exactly 9 digits; verify the registration type before saving.");

    if (data.taxYearStartMonth !== undefined) {
      const month = Number(data.taxYearStartMonth);
      if (!Number.isInteger(month) || month < 1 || month > 12) return fail(res, 400, "Tax year start month must be between 1 and 12");
      data.taxYearStartMonth = month;
    }
    if (data.statutoryReviewCycleMonths !== undefined) {
      const months = Number(data.statutoryReviewCycleMonths);
      if (!Number.isInteger(months) || months < 1 || months > 24) return fail(res, 400, "Statutory administrative review cycle must be between 1 and 24 months.");
      data.statutoryReviewCycleMonths = months;
    }
    if (data.salaryBasis !== undefined) {
      data.salaryBasis = String(data.salaryBasis).toUpperCase();
      if (!["MONTHLY", "ANNUAL"].includes(data.salaryBasis)) return fail(res, 400, "Salary basis must be MONTHLY or ANNUAL");
    }
    if (data.payFrequency !== undefined) {
      data.payFrequency = String(data.payFrequency).toUpperCase();
      if (data.payFrequency !== "MONTHLY") return fail(res, 400, "Only MONTHLY pay frequency is currently supported");
    }
    for (const key of ["enableOvertime", "enableIncomeTax", "enableSSF", "enableEPF", "enableOtherDeductions", "enableOtherEmployerContributions"]) {
      if (data[key] !== undefined && typeof data[key] !== "boolean") return fail(res, 400, `${key} must be true or false`);
    }

    const before = await prisma.companyProfile.findUnique({
      where: {
        id: 1,
      },
    });

    const after = await prisma.companyProfile.upsert({
      where: {
        id: 1,
      },
      update: data,
      create: {
        id: 1,
        companyName: data.companyName || "Company",
        ...data,
      },
    });

    await audit(req, "COMPANY_PROFILE_UPDATED", "COMPANY", 1, {
      changes: changedFields(before, after, allowed),
    });

    res.json(after);
  } catch {
    fail(res, 400, "Could not update company profile");
  }
});

app.post(
  "/api/company/logo",
  auth,
  allow(Role.ADMIN),
  upload.single("logo"),
  async (req, res) => {
    try {
      if (!req.file) {
        return fail(res, 400, "Valid image required");
      }
      if (!hasAllowedFileSignature(req.file)) { fs.unlink(req.file.path, () => {}); return fail(res, 400, "The uploaded file content does not match a supported JPEG, PNG or WebP image."); }

      const url = `/uploads/${req.file.filename}`;

      await prisma.companyProfile.upsert({
        where: {
          id: 1,
        },
        update: {
          logoUrl: url,
        },
        create: {
          id: 1,
          companyName: "Company",
          logoUrl: url,
        },
      });

      await audit(req, "COMPANY_LOGO_UPDATED", "COMPANY", 1, {});

      res.json({
        logoUrl: url,
      });
    } catch {
      fail(res, 400, "Could not upload company logo");
    }
  },
);

app.get(
  "/api/admin/account-limits",
  auth,
  allow(Role.ADMIN),
  async (_req, res) => {
    const l = await prisma.accountLimit.upsert({
      where: {
        id: 1,
      },
      update: {},
      create: {
        id: 1,
        maxAdmins: 3,
        maxHr: 10,
        maxPayrollManagers: 5,
      },
    });

    const counts = await Promise.all([
      prisma.user.count({
        where: {
          role: Role.ADMIN,
          isActive: true,
        },
      }),
      prisma.user.count({
        where: {
          role: Role.HR,
          isActive: true,
        },
      }),
      prisma.user.count({
        where: {
          role: Role.PAYROLL_MANAGER,
          isActive: true,
        },
      }),
    ]);

    res.json({
      limits: l,
      active: {
        ADMIN: counts[0],
        HR: counts[1],
        PAYROLL_MANAGER: counts[2],
      },
    });
  },
);

app.patch(
  "/api/admin/account-limits",
  auth,
  allow(Role.ADMIN),
  async (req, res) => {
    try {
      const current = await prisma.accountLimit.upsert({
        where: {
          id: 1,
        },
        update: {},
        create: {
          id: 1,
          maxAdmins: 3,
          maxHr: 10,
          maxPayrollManagers: 5,
        },
      });

      const data = {};

      if (req.body.maxAdmins !== undefined) {
        data.maxAdmins = Math.max(1, Number(req.body.maxAdmins));
      }

      if (req.body.maxHr !== undefined) {
        data.maxHr = Math.max(1, Number(req.body.maxHr));
      }

      if (req.body.maxPayrollManagers !== undefined) {
        data.maxPayrollManagers = Math.max(
          1,
          Number(req.body.maxPayrollManagers),
        );
      }

      const active = await Promise.all([
        prisma.user.count({
          where: {
            role: Role.ADMIN,
            isActive: true,
          },
        }),
        prisma.user.count({
          where: {
            role: Role.HR,
            isActive: true,
          },
        }),
        prisma.user.count({
          where: {
            role: Role.PAYROLL_MANAGER,
            isActive: true,
          },
        }),
      ]);

      if (
        data.maxAdmins < active[0] ||
        data.maxHr < active[1] ||
        data.maxPayrollManagers < active[2]
      ) {
        return fail(
          res,
          400,
          "A limit cannot be lower than the current active account count",
        );
      }

      const x = await prisma.accountLimit.update({
        where: {
          id: current.id,
        },
        data,
      });

      await audit(req, "ACCOUNT_LIMITS_UPDATED", "ACCOUNT_LIMIT", 1, {
        from: current,
        to: x,
      });

      res.json(x);
    } catch {
      fail(res, 400, "Could not update account limits");
    }
  },
);

app.get("/api/me/permissions", auth, async (req, res) => {
  try {
    const state = await permissionState(req.user.id, req.user.role);
    res.set("Cache-Control", "no-store");
    return res.json({ userId: req.user.id, ...state });
  } catch (error) {
    logger.error("Could not resolve current-user permissions:", error);
    return fail(res, 500, "Could not load your permissions");
  }
});

app.get(
  "/api/permissions",
  auth,
  permission("PERMISSION_VIEW"),
  async (_req, res) =>
    res.json(
      await prisma.permission.findMany({
        orderBy: {
          code: "asc",
        },
      }),
    ),
);

app.get("/api/users/:id/permissions", auth, async (req, res) => {
  const id = num(req.params.id);
  // Users may read their own effective permissions. Only ADMIN may inspect another user.
  if (req.user.role !== Role.ADMIN && Number(req.user.id) !== id) {
    return fail(res, 403, "You may only view your own permissions");
  }
  const target = await prisma.user.findUnique({ where: { id }, select: { role: true } });
  if (!target) return fail(res, 404, "User not found");
  const state = await permissionState(id, target.role);
  res.json({ userId: id, ...state });
});

app.put(
  "/api/users/:id/permissions",
  auth,
  allow(Role.ADMIN),
  async (req, res) => {
    try {
      const id = num(req.params.id);
      const target = await prisma.user.findUnique({ where: { id }, select: { id: true, role: true } });
      if (!target) return fail(res, 404, "User not found");
      if (target.role === Role.ADMIN) return fail(res, 400, "Administrator permissions cannot be edited");

      const requested = Array.isArray(req.body.overrides) ? req.body.overrides : null;
      if (!requested) return fail(res, 400, "An overrides array is required");
      const allPermissions = await prisma.permission.findMany();
      const byCode = new Map(allPermissions.map((p) => [p.code, p]));
      const normalized = new Map();
      for (const item of requested) {
        if (!item || typeof item.code !== "string" || ![true, false, null].includes(item.granted)) {
          return fail(res, 400, "Each override must contain a permission code and granted true, false, or null");
        }
        if (!byCode.has(item.code)) return fail(res, 400, `Unknown permission: ${item.code}`);
        if (ADMIN_ONLY_PERMISSION_CODES.has(item.code)) {
          if (item.granted === true) return fail(res, 403, `This permission is reserved for administrators: ${item.code}`);
          continue;
        }
        normalized.set(item.code, item.granted);
      }

      const before = await permissionState(id, target.role);
      await prisma.$transaction(async (tx) => {
        const restrictedIds = allPermissions.filter((p) => ADMIN_ONLY_PERMISSION_CODES.has(p.code)).map((p) => p.id);
        if (restrictedIds.length) {
          await tx.userPermission.deleteMany({ where: { userId: id, permissionId: { in: restrictedIds } } });
        }
        for (const [code, granted] of normalized.entries()) {
          const permissionRow = byCode.get(code);
          if (granted === null) {
            await tx.userPermission.deleteMany({ where: { userId: id, permissionId: permissionRow.id } });
          } else {
            await tx.userPermission.upsert({
              where: { userId_permissionId: { userId: id, permissionId: permissionRow.id } },
              update: { granted, grantedById: req.user.id, createdAt: new Date() },
              create: { userId: id, permissionId: permissionRow.id, granted, grantedById: req.user.id },
            });
          }
        }
      });

      const after = await permissionState(id, target.role);
      const beforeSet = new Set(before.permissions);
      const afterSet = new Set(after.permissions);
      const grantedCodes = [...afterSet].filter((code) => !beforeSet.has(code));
      const revokedCodes = [...beforeSet].filter((code) => !afterSet.has(code));
      const changed = [...new Set([...grantedCodes, ...revokedCodes])];

      await audit(req, "PERMISSIONS_UPDATED", "USER", id, {
        granted: grantedCodes, revoked: revokedCodes,
        overrides: [...normalized.entries()].map(([code, granted]) => ({ code, state: granted === null ? "DEFAULT" : granted ? "GRANTED" : "REVOKED" })),
      });
      await security(req, req.user.id, "USER_PERMISSIONS_CHANGED", { targetUserId: id, granted: grantedCodes, revoked: revokedCodes });

      for (const code of grantedCodes) {
        const label = byCode.get(code)?.name || code;
        await notify(id, "Permission granted", `An administrator granted you permission: ${label} (${code}). This access remains active until changed.`, "SECURITY");
      }
      for (const code of revokedCodes) {
        const label = byCode.get(code)?.name || code;
        await notify(id, "Permission revoked", `An administrator revoked your permission: ${label} (${code}). This restriction remains active until changed.`, "SECURITY");
      }
      if (!changed.length && normalized.size) {
        await notify(id, "Permission settings updated", "An administrator updated your permission settings. Your effective access did not change.", "SECURITY");
      }
      res.json({ userId: id, ...after, granted: grantedCodes, revoked: revokedCodes });
    } catch (e) {
      logger.error("Permission update failed:", e);
      fail(res, 400, "Could not update permissions");
    }
  },
);

app.post("/api/auth/login", loginAttemptLimiter, async (req, res) => {
  try {
    const { email, password } = req.body;

    if (!email || !password) {
      return fail(res, 400, "Email and password are required");
    }
    const emailCheck = validateEmail(email);
    if (!emailCheck.valid) return fail(res, 400, emailCheck.message);

    const user = await prisma.user.findUnique({
      where: {
        email: normalizeEmail(email),
      },
      include: {
        employee: {
          include: {
            department: true,
            designation: true,
            branch: true,
          },
        },
      },
    });

    if (
      !user ||
      !user.isActive ||
      !(await bcrypt.compare(password, user.passwordHash))
    ) {
      return fail(res, 401, "Invalid credentials");
    }
    if (!user.activatedAt) return fail(res, 403, "Email verification is required. Open the activation link sent to your email address, then set your password before signing in.");

    const rawSession = randomToken();

    const session = await prisma.session.create({
      data: {
        userId: user.id,
        tokenHash: hashToken(rawSession),
        expiresAt: new Date(Date.now() + 12 * 60 * 60 * 1000),
        ipAddress: clientIp(req),
        userAgent: req.headers["user-agent"] || null,
      },
    });

    const token = await sign(user, session.id);
    req.user = { id: user.id, role: user.role };

    await prisma.user.update({
      where: {
        id: user.id,
      },
      data: {
        lastLoginAt: new Date(),
        activatedAt: user.activatedAt || new Date(),
      },
    });

    await audit(req, "LOGIN", "USER", user.id, {
      email: user.email,
    });

    await security(req, user.id, "LOGIN", {
      email: user.email,
    });

    res.json({
      token,
      user: {
        id: user.id,
        email: user.email,
        role: user.role,
        employee: user.employee,
        permissions: await effectivePermissions(user.id, user.role),
      },
    });
  } catch (e) {
    logger.error(e);
    fail(res, 500, "Login failed");
  }
});

app.post("/api/auth/logout", auth, async (req, res) => {
  try {
    if (req.user.sid) {
      await prisma.session.updateMany({
        where: {
          id: Number(req.user.sid),
          userId: req.user.id,
        },
        data: {
          revokedAt: new Date(),
        },
      });
    }

    await audit(req, "LOGOUT", "USER", req.user.id, {});

    await security(req, req.user.id, "LOGOUT");

    res.json({
      message: "Signed out",
    });
  } catch {
    res.json({
      message: "Signed out",
    });
  }
});

app.get("/api/auth/me", auth, async (req, res) => {
  const user = await prisma.user.findUnique({
    where: {
      id: req.user.id,
    },
    select: safeUser,
  });

  if (!user) {
    return fail(res, 404, "User not found");
  }

  res.json(user);
});

app.post("/api/auth/change-password", auth, async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body;

    if (!newPassword || newPassword.length < 8) {
      return fail(res, 400, "New password must be at least 8 characters");
    }

    const since =
      req.user.role === Role.EMPLOYEE
        ? new Date(Date.now() - 7 * 24 * 60 * 60 * 1000)
        : new Date(Date.now() - 24 * 60 * 60 * 1000);

    const changes = await prisma.auditLog.count({
      where: {
        userId: req.user.id,
        action: "PASSWORD_CHANGED",
        createdAt: {
          gte: since,
        },
      },
    });

    const limit = req.user.role === Role.EMPLOYEE ? 1 : 3;

    if (changes >= limit) {
      return fail(
        res,
        429,
        `Password change limit reached (${limit}). Use Forgot Password or request the required approval.`,
      );
    }

    const u = await prisma.user.findUnique({
      where: {
        id: req.user.id,
      },
    });

    if (!(await bcrypt.compare(currentPassword, u.passwordHash))) {
      return fail(res, 400, "Current password is incorrect");
    }

    await prisma.user.update({
      where: {
        id: u.id,
      },
      data: {
        passwordHash: await bcrypt.hash(newPassword, 12),
        mustChangePassword: false,
      },
    });

    await audit(req, "PASSWORD_CHANGED", "USER", u.id, {});

    await security(req, u.id, "PASSWORD_CHANGED");

    await notify(
      u.id,
      "Password changed",
      "Your PayrollPro password was changed successfully.",
      "SECURITY",
    );

    res.json({
      message: "Password changed",
    });
  } catch (e) {
    logger.error(e);
    fail(res, 500, "Could not change password");
  }
});

app.post("/api/auth/forgot-password", async (req, res) => {
  try {
    const email = normalizeEmail(req.body.email);

    if (!email) {
      return fail(res, 400, "Email is required");
    }

    const user = await prisma.user.findUnique({
      where: {
        email,
      },
    });

    const response = {
      message: "If the account exists, a password reset has been initiated.",
    };

    if (!user) {
      return res.json(response);
    }

    await prisma.passwordResetToken.deleteMany({
      where: {
        userId: user.id,
        usedAt: null,
      },
    });

    const raw = crypto.randomBytes(32).toString("hex");

    const tokenHash = crypto.createHash("sha256").update(raw).digest("hex");

    await prisma.passwordResetToken.create({
      data: {
        userId: user.id,
        tokenHash,
        expiresAt: new Date(Date.now() + 15 * 60 * 1000),
        type: PasswordTokenType.PASSWORD_RESET,
      },
    });

    await security(req, user.id, "PASSWORD_RESET_REQUESTED");

    await audit(req, "PASSWORD_RESET_REQUESTED", "USER", user.id, {});

    await notify(
      user.id,
      "Password reset requested",
      "A password reset was requested for your account.",
      "SECURITY",
    );

    const resetUrl = `${(process.env.CLIENT_URL || "http://localhost:5173").replace(/\/$/, "")}/reset-password?token=${raw}`;

    await sendSecurityEmail({
      to: user.email,
      subject: "PayrollPro password reset",
      html: `
          <p>A password reset was requested for your PayrollPro account.</p>
          <p><a href="${resetUrl}">Reset your password</a></p>
          <p>This link expires in 15 minutes and can only be used once.</p>
        `,
    }).catch(() => {});

    if (process.env.NODE_ENV !== "production") {
      response.devResetToken = raw;
    }

    res.json(response);
  } catch (e) {
    logger.error(e);
    fail(res, 500, "Unable to process password reset request");
  }
});

app.post("/api/auth/reset-password", async (req, res) => {
  try {
    const raw = String(req.body.token || "");

    const newPassword = String(req.body.newPassword || "");

    if (raw.length < 32 || newPassword.length < 8) {
      return fail(res, 400, "A valid reset token and password are required");
    }

    const tokenHash = crypto.createHash("sha256").update(raw).digest("hex");

    const result = await prisma.$transaction(async (tx) => {
      const token = await tx.passwordResetToken.findUnique({
        where: {
          tokenHash,
        },
      });

      if (!token || token.usedAt || token.expiresAt <= new Date()) {
        throw new Error("Reset token is invalid or expired");
      }

      const hash = await bcrypt.hash(newPassword, 12);

      await tx.user.update({
        where: {
          id: token.userId,
        },
        data: {
          passwordHash: hash,
          mustChangePassword: false,
          ...(token.type === PasswordTokenType.ACTIVATION
            ? {
                isActive: true,
                activatedAt: new Date(),
                employee: {
                  update: {
                    status: "ACTIVE",
                  },
                },
              }
            : {}),
        },
      });

      await tx.passwordResetToken.update({
        where: {
          id: token.id,
        },
        data: {
          usedAt: new Date(),
        },
      });

      await tx.session.updateMany({
        where: {
          userId: token.userId,
          revokedAt: null,
        },
        data: {
          revokedAt: new Date(),
        },
      });

      return token.userId;
    });

    await security(req, result, "PASSWORD_RESET_COMPLETED");

    await audit(req, "PASSWORD_RESET_COMPLETED", "USER", result, {});

    await notify(
      result,
      "Password reset completed",
      "Your PayrollPro password was reset successfully.",
      "SECURITY",
    );

    res.json({
      message: "Password reset successfully",
    });
  } catch (e) {
    fail(
      res,
      400,
      e.message === "Reset token is invalid or expired"
        ? e.message
        : "Unable to reset password",
    );
  }
});
}
