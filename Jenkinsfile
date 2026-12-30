pipeline {
    agent any

    parameters {
        string(name: 'RELEASE_TAG', defaultValue: 'v1.2', description: 'Git tag to deploy (e.g. v1.2)')
    }

    environment {
        LAST_GOOD_TAG = 'v1.2'
    }

    stages {
        stage('Load Secrets (.env)') {
            steps {
                withCredentials([file(credentialsId: 'spendpulse-env', variable: 'ENV_FILE')]) {
                    sh 'cp "$ENV_FILE" .env && chmod 600 .env'
                }
            }
        }

        stage('Deploy Multi-DB Stack') {
            steps {
                sh 'docker rm -f spendpulse-web spendpulse-adminer 2>/dev/null || true; docker compose up -d --build --remove-orphans'
            }
        }

        stage('Smoke Test (Verify All 3 Databases)') {
            steps {
                sh '''
                    sleep 8
                    curl -fsS --retry 10 --retry-delay 3 --retry-connrefused http://localhost:3000/api/health || (echo "=== WEB LOGS ===" && docker logs spendpulse-web && exit 1)
                    echo ""
                    curl -fsS http://localhost:3000/api/summary > /dev/null
                    echo "Smoke test passed!"
                '''
            }
        }
    }

    post {
        success {
            echo "Deployment ${params.RELEASE_TAG} succeeded and all 3 databases are healthy."
        }
        failure {
            echo "Deployment failed! Attempting automatic rollback to ${env.LAST_GOOD_TAG}..."
            sh '''
                git fetch --tags
                git checkout ${LAST_GOOD_TAG}
                docker rm -f spendpulse-web spendpulse-adminer 2>/dev/null || true; docker compose up -d --build --remove-orphans
            '''
        }
        always {
            sh 'rm -f .env'
        }
    }
}