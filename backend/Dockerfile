
# Use Node.js LTS
FROM node:22-slim

# Set working directory
WORKDIR /app

# Copy dependency files
COPY package*.json ./

# Install dependencies
RUN npm ci

# Copy TypeScript configuration and backend source
COPY tsconfig.json ./
COPY src ./src

# Build the backend
RUN npm run build

# Production environment
ENV NODE_ENV=production

# Cloud Run default port
ENV PORT=8080

# Expose application port
EXPOSE 8080

# Start backend
CMD ["npm", "start"]
