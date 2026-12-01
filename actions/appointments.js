"use server";

import { db } from "@/lib/prisma";
import { auth } from "@clerk/nextjs/server";
import { revalidatePath } from "next/cache";
import { Vonage } from "@vonage/server-sdk";
import { addDays, addMinutes, format, isBefore, endOfDay } from "date-fns";
import { Auth } from "@vonage/auth";

// Initialize Vonage Video API client
const credentials = new Auth({
  applicationId: process.env.NEXT_PUBLIC_VONAGE_APPLICATION_ID,
  privateKey: process.env.VONAGE_PRIVATE_KEY,
});
const options = {};
const vonage = new Vonage(credentials, options);

/**
 * Book a new appointment with a doctor
 */
export async function bookAppointment(formData) {
  const { userId } = await auth();

  if (!userId) {
    throw new Error("Unauthorized");
  }

  try {
    // Get the patient user
    const patient = await db.user.findUnique({
      where: {
        clerkUserId: userId,
        role: "PATIENT",
      },
    });

    if (!patient) {
      throw new Error("Patient not found");
    }

    // Parse form data
    const doctorId = formData.get("doctorId");
    const startTimeValue = formData.get("startTime");
    const endTimeValue = formData.get("endTime");
    const descriptionValue = formData.get("description");

    // Validate input
    if (
      typeof doctorId !== "string" ||
      typeof startTimeValue !== "string" ||
      typeof endTimeValue !== "string"
    ) {
      throw new Error("Doctor, start time, and end time are required");
    }

    const startTime = new Date(startTimeValue);
    const endTime = new Date(endTimeValue);
    if (
      Number.isNaN(startTime.getTime()) ||
      Number.isNaN(endTime.getTime()) ||
      endTime <= startTime
    ) {
      throw new Error("A valid appointment time is required");
    }

    if (descriptionValue !== null && typeof descriptionValue !== "string") {
      throw new Error("Appointment description must be text");
    }

    const patientDescription = descriptionValue || null;

    // Check if the doctor exists and is verified
    const doctor = await db.user.findUnique({
      where: {
        id: doctorId,
        role: "DOCTOR",
        verificationStatus: "VERIFIED",
      },
    });

    if (!doctor) {
      throw new Error("Doctor not found or not verified");
    }

    // Check if the patient has enough credits (2 credits per appointment)
    if (patient.credits < 2) {
      throw new Error("Insufficient credits to book an appointment");
    }

    // Check if the requested time slot is available
    const overlappingAppointment = await db.appointment.findFirst({
      where: {
        doctorId: doctorId,
        status: "SCHEDULED",
        OR: [
          {
            // New appointment starts during an existing appointment
            startTime: {
              lte: startTime,
            },
            endTime: {
              gt: startTime,
            },
          },
          {
            // New appointment ends during an existing appointment
            startTime: {
              lt: endTime,
            },
            endTime: {
              gte: endTime,
            },
          },
          {
            // New appointment completely overlaps an existing appointment
            startTime: {
              gte: startTime,
            },
            endTime: {
              lte: endTime,
            },
          },
        ],
      },
    });

    if (overlappingAppointment) {
      throw new Error("This time slot is already booked");
    }

    // Keep the appointment and both credit balances in sync if any write fails.
    const appointment = await db.$transaction(async (tx) => {
      const patientCreditUpdate = await tx.user.updateMany({
        where: {
          id: patient.id,
          credits: { gte: 2 },
        },
        data: {
          credits: { decrement: 2 },
        },
      });

      if (patientCreditUpdate.count !== 1) {
        throw new Error("Insufficient credits to book an appointment");
      }

      await tx.creditTransaction.create({
        data: {
          userId: patient.id,
          amount: -2,
          type: "APPOINTMENT_DEDUCTION",
        },
      });
      await tx.creditTransaction.create({
        data: {
          userId: doctor.id,
          amount: 2,
          type: "APPOINTMENT_DEDUCTION",
        },
      });
      await tx.user.update({
        where: { id: doctor.id },
        data: { credits: { increment: 2 } },
      });

      return tx.appointment.create({
        data: {
          patientId: patient.id,
          doctorId: doctor.id,
          startTime,
          endTime,
          patientDescription,
          status: "SCHEDULED",
        },
      });
    });

    revalidatePath("/appointments");
    revalidatePath("/doctor");
    return { success: true, appointment: appointment };
  } catch (error) {
    console.error("Failed to book appointment:", error);
    const message = error instanceof Error ? error.message : "";
    const safeMessages = [
      "Patient not found",
      "Doctor, start time, and end time are required",
      "A valid appointment time is required",
      "Appointment description must be text",
      "Doctor not found or not verified",
      "Insufficient credits to book an appointment",
      "This time slot is already booked",
    ];

    return {
      success: false,
      error: safeMessages.includes(message)
        ? message
        : "Unable to book the appointment right now. Please try again.",
    };
  }
}

/**
 * Generate a Vonage Video API session
 */
async function createVideoSession() {
  try {
    assertVideoCredentialsConfigured();
    const session = await vonage.video.createSession({ mediaMode: "routed" });
    return session.sessionId;
  } catch (error) {
    throw new Error("Failed to create video session: " + error.message);
  }
}

function assertVideoCredentialsConfigured() {
  if (
    !process.env.NEXT_PUBLIC_VONAGE_APPLICATION_ID ||
    !process.env.VONAGE_PRIVATE_KEY
  ) {
    throw new Error("Vonage Video API credentials are not configured");
  }
}

/**
 * Generate a token for a video session
 * This will be called when either doctor or patient is about to join the call
 */
export async function generateVideoToken(formData) {
  const { userId } = await auth();

  if (!userId) {
    throw new Error("Unauthorized");
  }

  let videoStage = "validating the appointment";

  try {
    const user = await db.user.findUnique({
      where: {
        clerkUserId: userId,
      },
    });

    if (!user) {
      throw new Error("User not found");
    }

    const appointmentId = formData.get("appointmentId");

    if (!appointmentId) {
      throw new Error("Appointment ID is required");
    }

    // Find the appointment and verify the user is part of it
    const appointment = await db.appointment.findUnique({
      where: {
        id: appointmentId,
      },
    });

    if (!appointment) {
      throw new Error("Appointment not found");
    }

    // Verify the user is either the doctor or the patient for this appointment
    if (appointment.doctorId !== user.id && appointment.patientId !== user.id) {
      throw new Error("You are not authorized to join this call");
    }

    // Verify the appointment is scheduled
    if (appointment.status !== "SCHEDULED") {
      throw new Error("This appointment is not currently scheduled");
    }

    // Verify the appointment is within a valid time range (e.g., starting 5 minutes before scheduled time)
    const now = new Date();
    const appointmentTime = new Date(appointment.startTime);
    const timeDifference = (appointmentTime - now) / (1000 * 60); // difference in minutes

    if (timeDifference > 30) {
      throw new Error(
        "The call will be available 30 minutes before the scheduled time"
      );
    }

    // Create the video session only when someone is ready to join the call.
    if (!appointment.videoSessionId) {
      videoStage = "creating a video session";
      const sessionId = await createVideoSession();
      const sessionUpdate = await db.appointment.updateMany({
        where: {
          id: appointmentId,
          videoSessionId: null,
        },
        data: {
          videoSessionId: sessionId,
        },
      });

      if (sessionUpdate.count === 1) {
        appointment.videoSessionId = sessionId;
      } else {
        const latestAppointment = await db.appointment.findUnique({
          where: { id: appointmentId },
          select: { videoSessionId: true },
        });

        if (!latestAppointment?.videoSessionId) {
          throw new Error("Failed to prepare the video session");
        }

        appointment.videoSessionId = latestAppointment.videoSessionId;
      }
    }

    // Generate a token for the video session
    // Token expires 2 hours after the appointment start time
    videoStage = "generating video access";
    assertVideoCredentialsConfigured();
    const appointmentEndTime = new Date(appointment.endTime);
    const expirationTime =
      Math.floor(appointmentEndTime.getTime() / 1000) + 60 * 60; // 1 hour after end time

    // Use user's name and role as connection data
    const connectionData = JSON.stringify({
      name: user.name,
      role: user.role,
      userId: user.id,
    });

    // Generate the token with appropriate role and expiration
    const token = vonage.video.generateClientToken(appointment.videoSessionId, {
      role: "publisher", // Both doctor and patient can publish streams
      expireTime: expirationTime,
      data: connectionData,
    });

    // Update the appointment with the token
    videoStage = "saving video access";
    await db.appointment.update({
      where: {
        id: appointmentId,
      },
      data: {
        videoSessionToken: token,
      },
    });

    return {
      success: true,
      videoSessionId: appointment.videoSessionId,
      token: token,
    };
  } catch (error) {
    console.error(`Failed to generate video token while ${videoStage}:`, error);
    const message = error instanceof Error ? error.message : "";
    const safeMessages = [
      "User not found",
      "Appointment ID is required",
      "Appointment not found",
      "You are not authorized to join this call",
      "This appointment is not currently scheduled",
      "The call will be available 30 minutes before the scheduled time",
      "Vonage Video API credentials are not configured",
    ];

    return {
      success: false,
      error: safeMessages.includes(message)
        ? message
        : videoStage === "creating a video session"
        ? "Vonage could not create the video session. Check the server's Vonage project credentials and Video API configuration."
        : videoStage === "generating video access"
        ? "Vonage could not generate video access. Check the application ID and private key configuration."
        : videoStage === "saving video access"
        ? "Could not save video access. Please try again."
        : "Unable to start the video consultation. Please try again later.",
    };
  }
}

/**
 * Get doctor by ID
 */
export async function getDoctorById(doctorId) {
  try {
    const doctor = await db.user.findUnique({
      where: {
        id: doctorId,
        role: "DOCTOR",
        verificationStatus: "VERIFIED",
      },
    });

    if (!doctor) {
      throw new Error("Doctor not found");
    }

    return { doctor };
  } catch (error) {
    console.error("Failed to fetch doctor:", error);
    throw new Error("Failed to fetch doctor details");
  }
}

/**
 * Get available time slots for booking for the next 4 days
 */
export async function getAvailableTimeSlots(doctorId) {
  try {
    // Validate doctor existence and verification
    const doctor = await db.user.findUnique({
      where: {
        id: doctorId,
        role: "DOCTOR",
        verificationStatus: "VERIFIED",
      },
    });

    if (!doctor) {
      throw new Error("Doctor not found or not verified");
    }

    // Fetch the doctor's availability records
    const availabilities = await db.availability.findMany({
      where: {
        doctorId: doctor.id,
        status: "AVAILABLE",
      },
      orderBy: {
        startTime: "asc",
      },
    });

    // Get the next 4 days
    const now = new Date();
    const days = [now, addDays(now, 1), addDays(now, 2), addDays(now, 3)];

    // A doctor without availability is a valid state, not an error:
    // return empty days so the profile page can show "no slots available".
    if (availabilities.length === 0) {
      return {
        days: days.map((day) => ({
          date: format(day, "yyyy-MM-dd"),
          displayDate: format(day, "EEEE, MMMM d"),
          slots: [],
        })),
      };
    }

    // Fetch existing appointments for the doctor over the next 4 days
    const lastDay = endOfDay(days[3]);
    const existingAppointments = await db.appointment.findMany({
      where: {
        doctorId: doctor.id,
        status: "SCHEDULED",
        startTime: {
          lte: lastDay,
        },
      },
    });

    const availableSlotsByDay = {};

    // For each of the next 4 days, generate available slots
    for (const day of days) {
      const dayString = format(day, "yyyy-MM-dd");
      availableSlotsByDay[dayString] = [];

      // Generate 30-minute slots for every availability window on this day
      for (const availability of availabilities) {
        // Create a copy of the availability start/end times for this day
        const availabilityStart = new Date(availability.startTime);
        const availabilityEnd = new Date(availability.endTime);

        // Set the day to the current day we're processing
        availabilityStart.setFullYear(
          day.getFullYear(),
          day.getMonth(),
          day.getDate()
        );
        availabilityEnd.setFullYear(
          day.getFullYear(),
          day.getMonth(),
          day.getDate()
        );

        let current = new Date(availabilityStart);
        const end = new Date(availabilityEnd);

        while (
          isBefore(addMinutes(current, 30), end) ||
          +addMinutes(current, 30) === +end
        ) {
          const next = addMinutes(current, 30);

          // Skip past slots
          if (isBefore(current, now)) {
            current = next;
            continue;
          }

          const overlaps = existingAppointments.some((appointment) => {
            const aStart = new Date(appointment.startTime);
            const aEnd = new Date(appointment.endTime);

            return (
              (current >= aStart && current < aEnd) ||
              (next > aStart && next <= aEnd) ||
              (current <= aStart && next >= aEnd)
            );
          });

          const alreadyAdded = availableSlotsByDay[dayString].some(
            (slot) => slot.startTime === current.toISOString()
          );

          if (!overlaps && !alreadyAdded) {
            availableSlotsByDay[dayString].push({
              startTime: current.toISOString(),
              endTime: next.toISOString(),
              formatted: `${format(current, "h:mm a")} - ${format(
                next,
                "h:mm a"
              )}`,
              day: format(current, "EEEE, MMMM d"),
            });
          }

          current = next;
        }
      }

      // Keep slots in chronological order
      availableSlotsByDay[dayString].sort(
        (a, b) => new Date(a.startTime) - new Date(b.startTime)
      );
    }

    // Convert to array of slots grouped by day for easier consumption by the UI
    const result = Object.entries(availableSlotsByDay).map(([date, slots]) => ({
      date,
      displayDate:
        slots.length > 0
          ? slots[0].day
          : format(new Date(date), "EEEE, MMMM d"),
      slots,
    }));

    return { days: result };
  } catch (error) {
    console.error("Failed to fetch available slots:", error);
    throw new Error("Failed to fetch available time slots: " + error.message);
  }
}
